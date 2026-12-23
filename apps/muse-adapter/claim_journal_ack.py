#!/usr/bin/env python3
"""Claim -> durable journal (fsync, dedupe) -> ACK immediately.

The woken worker runs this FIRST, before any processing. Processing
then happens from the journal, so a slow worker turn can never burn
the 300 s claim lease, and a redelivered batch is deduplicated by
message id against the journal instead of being processed twice.
Delivery stays at-least-once; the journal makes processing idempotent.

State (KANSO_ADAPTER_STATE_DIR, default ~/.kanso-relay/muse-adapter):
  busy.json      worker start marker the detect-only hook defers on
  journal.jsonl  one fsynced line per newly seen message (full content;
                 treat as sensitive, keep the state dir mode 700)
  metrics.jsonl  one line per run: counts and claim/journal/ack timings
  worker.lock    flock so two workers never claim/journal concurrently

Output: JSON {batch_id, acked, missing, duplicates, new_messages}.
new_messages are the journaled messages not seen before, each with a
_route decision from route.py. A second concurrent run prints
{"skipped": "worker_lock_held", ...} and claims nothing.
"""
import fcntl
import json
import os
import pathlib
import sys
import time
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import config  # noqa: E402
from route import route as _route  # noqa: E402


def make_req(url=None, token_path=None):
    base = (url or config.relay_url()).rstrip("/")
    token_file = token_path or config.token_file()

    def req(method, path, body=None):
        token = token_file.read_text(encoding="utf-8").strip()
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


def append_fsync(path, line):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(line + "\n")
        handle.flush()
        os.fsync(handle.fileno())


def _seen_ids(journal):
    seen = set()
    if journal.exists():
        for line in journal.read_text(encoding="utf-8").splitlines():
            try:
                seen.add(json.loads(line)["message"]["id"])
            except Exception:
                continue
    return seen


def claim_journal_ack(req, state, route_fn=_route, now_ms=None):
    """Run one claim/journal/ack cycle. Raises before ACK on failure,
    so the lease expires and the batch is redelivered; anything
    already journaled is then deduplicated, never reprocessed."""
    now_ms = now_ms or (lambda: int(time.time() * 1000))
    state = pathlib.Path(state)
    journal = state / "journal.jsonl"
    metrics = state / "metrics.jsonl"
    t0 = now_ms()
    state.mkdir(parents=True, exist_ok=True)
    (state / "busy.json").write_text(
        json.dumps({"worker_start_ms": t0, "pid": os.getpid()}),
        encoding="utf-8",
    )
    seen = _seen_ids(journal)
    try:
        claim = req("POST", "/queue/claim", {})
        t_claim = now_ms()
        batch_id = claim.get("batchId")
        entries = claim.get("entries") or []
        messages = claim.get("messages") or []
        new, duplicates = [], 0
        for message in messages:
            if message.get("id") in seen:
                duplicates += 1
                continue
            append_fsync(
                journal,
                json.dumps(
                    {
                        "journaled_ms": now_ms(),
                        "batch_id": batch_id,
                        "message": message,
                    },
                    ensure_ascii=False,
                ),
            )
            seen.add(message.get("id"))
            routed = dict(message)
            routed["_route"] = route_fn(message)
            new.append(routed)
        t_journal = now_ms()
        acked, missing = [], []
        if batch_id and entries:
            result = req(
                "POST",
                "/queue/ack",
                {
                    "batchId": batch_id,
                    "entryIds": [entry["id"] for entry in entries],
                },
            )
            acked = result.get("acked", [])
            missing = result.get("missing", [])
        t_ack = now_ms()
    except Exception as error:
        append_fsync(
            metrics,
            json.dumps(
                {
                    "worker_start_ms": t0,
                    "error": type(error).__name__,
                    "elapsed_ms": now_ms() - t0,
                }
            ),
        )
        raise
    append_fsync(
        metrics,
        json.dumps(
            {
                "batch_id": batch_id,
                "count": len(messages),
                "new": len(new),
                "duplicates": duplicates,
                "acked": len(acked),
                "missing": len(missing),
                "worker_start_ms": t0,
                "claim_ms": t_claim - t0,
                "journal_ms": t_journal - t_claim,
                "ack_ms": t_ack - t_journal,
            }
        ),
    )
    return {
        "batch_id": batch_id,
        "acked": acked,
        "missing": missing,
        "duplicates": duplicates,
        "new_messages": new,
    }


def main():
    state = config.state_dir()
    state.mkdir(parents=True, exist_ok=True)
    lock_handle = open(state / "worker.lock", "a+", encoding="utf-8")
    try:
        fcntl.flock(lock_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print(
            json.dumps(
                {"skipped": "worker_lock_held", "new_messages": []}
            )
        )
        return 0
    try:
        result = claim_journal_ack(make_req(), state)
    except Exception as error:  # surfaced to the worker, never hidden
        print(
            json.dumps(
                {"error": type(error).__name__, "detail": str(error)[:300]}
            ),
            file=sys.stderr,
        )
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
