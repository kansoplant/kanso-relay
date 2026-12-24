#!/usr/bin/env python3
"""Claim -> journal -> process (lease auto-renewed) -> ACK.

ACK only after durable processing. Claim journals every message
(fsync), starts the renewer, and ACKs immediately only strict
confirmation/no-effect messages and already-completed duplicates.
Complete fsyncs `completed`, then ACKs; crash replay reuses the
per-message UUID effect key (at-least-once, bounded duplicates).
For a reply the worker supplies only `--reply-text` and
`--report-kind`: this hook-owned flow reads the journaled
`_reply_route`, preserves recipient/origin/task, sends canonical
extensions (legacy only on explicit extension rejection), then
records completion and ACKs. Agents never choose envelope fields.
Heartbeat/status/compact are bounded local operations. State:
journal.jsonl (sensitive), metrics.jsonl (bounded IDs only),
busy.json, worker.lock under KANSO_ADAPTER_STATE_DIR.
"""
import argparse
import fcntl
import json
import os
import pathlib
import stat
import sys
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import adapter_state as st  # noqa: E402
import config  # noqa: E402
import reply_flow  # noqa: E402
from route import reply_route as _reply_route  # noqa: E402
from route import route as _route  # noqa: E402

RESULT_KINDS = ("effect", "delivered", "replied", "no_effect")


def make_req(url=None, token_path=None):
    base = (url or config.relay_url()).rstrip("/")
    token_file = token_path or config.token_file()

    def req(method, path, body=None):
        token = pathlib.Path(token_file).read_text(
            encoding="utf-8"
        ).strip()
        request = urllib.request.Request(
            base + path,
            method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "User-Agent": "muse-kanso-relay-adapter/2",
            },
        )
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.loads(response.read() or b"{}")

    return req


def check_token_file(token_path=None):
    """Refuse a token file readable by group/other or a symlink."""
    path = pathlib.Path(token_path or config.token_file()).expanduser()
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or info.st_mode & 0o077:
        raise PermissionError("token file must be a regular mode-600 file")
    return path


def _ack(req, batch_id, entry_ids):
    if not batch_id or not entry_ids:
        return [], []
    result = req("POST", "/queue/ack",
                 {"batchId": batch_id, "entryIds": list(entry_ids)})
    return result.get("acked") or [], result.get("missing") or []


def _is_no_effect(decision):
    return (
        decision.get("action") == "silent"
        and decision.get("report_kind") == "confirmation"
    )


def claim_batch(req, state, route_fn=_route,
                reply_route_fn=_reply_route, spawn=None,
                now_ms=st.now_ms):
    """One claim/journal cycle. ACKs only no-effect/completed."""
    state = pathlib.Path(state)
    state.mkdir(parents=True, exist_ok=True)
    t0 = now_ms()
    busy = st.read_busy(state)
    if busy:
        pid = busy.get("pid") or 0
        heartbeat = busy.get("heartbeat_ms") or busy.get(
            "worker_start_ms") or 0
        alive = False
        if isinstance(pid, int) and pid > 0:
            try:
                os.kill(pid, 0)
                alive = True
            except OSError:
                alive = False
        fresh = 0 <= t0 - int(heartbeat) < 600_000
        if alive and fresh:
            # A live worker owns a batch: claiming now would steal
            # its busy marker and stop its lease renewer.
            st.metric(state, "claim", "skipped_lock",
                      batch_id=busy.get("batch_id"))
            return {"skipped": "worker_busy", "new_messages": [],
                    "pending_completion": []}
        st.clear_busy(state)  # stale: crashed worker, recover
        st.metric(state, "claim", "stale_busy_cleared",
                  batch_id=busy.get("batch_id"))
    try:
        compacted = st.maybe_compact_journal(
            state,
            retention_ms=config.journal_retention_ms(),
            max_completed=config.journal_max_completed(),
            compact_lines=config.journal_compact_lines(),
            compact_bytes=config.journal_compact_bytes())
        if compacted:
            st.metric(state, "journal_compact", "ok", counts={
                "before_lines": compacted["before_lines"],
                "after_lines": compacted["after_lines"],
                "completed_dropped": compacted["completed_dropped"],
            })
    except Exception as error:  # hygiene only: never block claim
        st.metric(state, "journal_compact", "error", error=error)
    folded = st.read_journal(state)
    try:
        claim = req("POST", "/queue/claim", {})
        t_claim = now_ms()
        batch_id = claim.get("batchId")
        entries = claim.get("entries") or []
        messages = claim.get("messages") or []
        entry_by_message = {
            e.get("messageId"): e.get("id")
            for e in entries if isinstance(e, dict)
        }
        to_process, ack_now = [], []
        counts = {"claimed": len(messages), "new": 0, "resumed": 0,
                  "completed_duplicates": 0, "confirmations": 0,
                  "anomalies": 0}
        for message in messages:
            mid = message.get("id") if isinstance(message, dict) else None
            entry_id = entry_by_message.get(mid)
            if not mid or not entry_id:
                counts["anomalies"] += 1
                continue  # never ACK what we cannot journal/identify
            prior = folded.get(mid) or {}
            if prior.get("completed"):
                counts["completed_duplicates"] += 1
                ack_now.append(entry_id)
                continue
            decision = route_fn(message)
            reply, reply_warning = reply_route_fn(message)
            resumed = bool(prior.get("message"))
            st.append_fsync(state / "journal.jsonl", {
                "event": "claimed", "ts_ms": now_ms(),
                "message_id": mid, "batch_id": batch_id,
                "entry_id": entry_id, "route": decision,
                "reply_route": reply,
                "message": message,
            })
            if _is_no_effect(decision):
                st.append_fsync(state / "journal.jsonl", {
                    "event": "no_effect", "ts_ms": now_ms(),
                    "message_id": mid, "batch_id": batch_id,
                    "entry_id": entry_id, "result": "no_effect",
                })
                counts["confirmations"] += 1
                ack_now.append(entry_id)
                continue
            counts["resumed" if resumed else "new"] += 1
            routed = dict(message)
            routed["_route"] = decision
            routed["_reply_route"] = reply
            if reply_warning:
                routed["_reply_route_warning"] = reply_warning
            routed["_effect_idempotency_key"] = st.effect_key(mid)
            routed["_resumed"] = resumed
            to_process.append(routed)
        t_journal = now_ms()
        acked, missing = _ack(req, batch_id, ack_now)
        t_ack = now_ms()
    except Exception as error:
        st.metric(state, "claim", "error",
                  timings={"elapsed": now_ms() - t0}, error=error)
        raise
    renewer_pid = None
    if to_process and batch_id:
        st.write_busy(state, batch_id, os.getpid())
        if spawn is not None:
            renewer_pid = spawn(state, batch_id)
            if renewer_pid:
                busy = st.read_busy(state) or {}
                busy["pid"] = renewer_pid
                st.atomic_write_json(state / "busy.json", busy)
    elif batch_id:
        st.clear_busy(state, batch_id)
    st.metric(
        state, "claim", "ok" if messages else "empty",
        counts={**counts, "acked_immediately": len(acked),
                "missing": len(missing),
                "pending_completion": len(to_process)},
        timings={"claim": t_claim - t0, "journal": t_journal - t_claim,
                 "ack": t_ack - t_journal},
        batch_id=batch_id,
        message_ids=[m["id"] for m in to_process],
    )
    return {
        "batch_id": batch_id,
        "acked_immediately": acked,
        "missing": missing,
        "counts": counts,
        "renewer_pid": renewer_pid,
        "new_messages": to_process,
        "pending_completion": [m["id"] for m in to_process],
    }



def complete_message(req, state, message_id, result_kind="effect",
                     reply_text=None, report_kind="result",
                     send_reply_fn=None, now_ms=st.now_ms):
    """Record durable completion (fsync), then ACK that entry.

    Reply content/kind come from the agent; envelope fields,
    idempotency and fallback are hook-owned from the journal.
    """
    if result_kind not in RESULT_KINDS:
        raise ValueError(f"result_kind must be one of {RESULT_KINDS}")
    reply_flow.validate_reply_args(result_kind, reply_text, report_kind)
    state = pathlib.Path(state)
    t0 = now_ms()
    slot = st.read_journal(state).get(message_id)
    if not slot:
        raise KeyError("message not journaled; claim first")
    if slot.get("completed"):  # incl. compacted tombstone (no content)
        # Idempotent replay: ACK the live entry, never re-effect.
        acked, missing = _ack(req, slot.get("batch_id"),
                              [slot["entry_id"]] if slot.get("entry_id") else [])
        st.metric(state, "complete", "already_completed",
                  counts={"acked": len(acked), "missing": len(missing)},
                  timings={"elapsed": now_ms() - t0},
                  batch_id=slot.get("batch_id"),
                  message_ids=[message_id])
        return {"message_id": message_id, "acked": acked,
                "missing": missing, "already_completed": True}
    if not slot.get("message"):
        raise KeyError("message not journaled; claim first")
    reply_outcome = reply_flow.perform_reply(
        slot, message_id, result_kind, reply_text, report_kind,
        send_reply_fn=send_reply_fn)
    completed = {
        "event": "completed", "ts_ms": now_ms(),
        "message_id": message_id, "batch_id": slot.get("batch_id"),
        "entry_id": slot.get("entry_id"), "result": result_kind,
    }
    if reply_outcome is not None:
        completed["reply"] = {
            "report_kind": report_kind,
            "fallback": bool(reply_outcome.get("fallback")),
        }
    st.append_fsync(state / "journal.jsonl", completed)
    t_journal = now_ms()
    try:
        acked, missing = _ack(
            req, slot.get("batch_id"),
            [slot["entry_id"]] if slot.get("entry_id") else [],
        )
    except Exception as error:
        # Completion is durable; redelivery will ACK immediately.
        st.metric(state, "complete", "error",
                  timings={"journal": t_journal - t0,
                           "elapsed": now_ms() - t0},
                  batch_id=slot.get("batch_id"),
                  message_ids=[message_id], error=error)
        raise
    remaining = [
        mid for mid, s in st.read_journal(state).items()
        if s.get("batch_id") == slot.get("batch_id")
        and s.get("message") and not s.get("completed")
    ]
    if not remaining:
        st.clear_busy(state, slot.get("batch_id"))
    else:
        st.touch_busy(state, slot.get("batch_id"), progress=True)
    st.metric(
        state, "complete",
        "ok" if acked else "ack_missing",
        counts={"acked": len(acked), "missing": len(missing),
                "remaining_in_batch": len(remaining)},
        timings={"journal": t_journal - t0, "ack": now_ms() - t_journal},
        batch_id=slot.get("batch_id"), message_ids=[message_id],
    )
    outcome = {"message_id": message_id, "acked": acked,
               "missing": missing,
               "remaining_in_batch": len(remaining),
               "next_action": "claim_again" if not remaining else "process"}
    if reply_outcome is not None:
        outcome["reply_fallback"] = bool(reply_outcome.get("fallback"))
        outcome["report_kind"] = report_kind
    return outcome


def pending_count(req):
    """Detect-only drain recheck: pending total, claims nothing."""
    result = req("GET", "/queue?status=pending&limit=1")
    total = result.get("total")
    return int(total) if isinstance(total, int) else None


def _locked(state, fn):
    state.mkdir(parents=True, exist_ok=True)
    handle = open(state / "worker.lock", "a+", encoding="utf-8")
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return {"skipped": "worker_lock_held", "new_messages": []}
    try:
        return fn()
    finally:
        handle.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("claim")
    done = sub.add_parser("complete")
    done.add_argument("--message-id", required=True)
    done.add_argument("--result", default="effect", choices=RESULT_KINDS)
    done.add_argument("--reply-text", default=None,
                      help="reply content; hook supplies the envelope")
    done.add_argument("--report-kind", default="result",
                      choices=reply_flow.REPORT_KINDS,
                      help="semantic reply kind only")
    sub.add_parser("heartbeat")
    sub.add_parser("status")
    sub.add_parser("compact")
    args = parser.parse_args(argv)
    command = args.command or "claim"
    state = config.state_dir()
    try:
        if command == "status":
            folded = st.read_journal(state)
            print(json.dumps({
                "journaled": len(folded),
                "completed": sum(1 for s in folded.values()
                                 if s.get("completed")),
                "incomplete": sum(1 for s in folded.values()
                                  if s.get("message")
                                  and not s.get("completed")),
                **st.journal_stats(state),
                "busy": bool(st.read_busy(state)),
            }))
            return 0
        if command == "compact":
            result = _locked(state, lambda: st.compact_journal(
                state,
                retention_ms=config.journal_retention_ms(),
                max_completed=config.journal_max_completed()))
            print(json.dumps(result))
            return 0
        if command == "heartbeat":
            print(json.dumps({"heartbeat": st.touch_busy(state, progress=True)}))
            return 0
        check_token_file()
        req = make_req()
        if command == "complete":
            result = _locked(state, lambda: complete_message(
                req, state, args.message_id, args.result,
                reply_text=args.reply_text,
                report_kind=args.report_kind))
            if "skipped" not in result:
                result["pending_after"] = pending_count(req)
        else:
            from renewer import spawn_renewer

            result = _locked(state, lambda: claim_batch(
                req, state, spawn=spawn_renewer))
    except Exception as error:  # class only: never leak content/secret
        print(json.dumps({"error": type(error).__name__}), file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
