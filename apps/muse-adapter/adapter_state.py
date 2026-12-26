#!/usr/bin/env python3
"""Durable adapter state: append-only journal, metrics, busy marker.

Journal events (one fsynced JSON line each, journal.jsonl):
  claimed    message claimed under a batch/entry, not yet processed
  completed  durable processing finished (effect recorded) — only
             after this event may the entry be ACKed
  no_effect  confirmation / no-effect message; completed implicitly

A torn final line (crash mid-append) is ignored on read: that event
never became durable, the entry was never ACKed, and the lease
redelivery replays it. Delivery is at-least-once; the journal plus
per-message effect idempotency keys make processing idempotent and
bound duplicates to at most one re-attempt per crash window.

Metrics and logs carry counts, timings, result enums and bounded
IDs only — never message content, tokens or free-text errors.

Retention: full message content lives in the journal only while a
message is incomplete. Compaction (threshold-triggered in claim,
or the `compact` command) reduces completed entries to
content-free tombstones bounded by age and count, so neither
content nor the file grows without limit; see compact_journal().
"""
import hashlib
import json
import os
import pathlib
import re
import time
import uuid

_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
RESULTS = (
    "ok", "empty", "skipped_lock", "error", "ack_missing",
    "already_completed", "confirmation_no_effect", "renewed",
    "renew_failed", "progress_stale", "stale_busy_cleared",
    "invalid_routing", "token_insecure", "dry_run",
    "quarantined", "quarantine_failed",
)


def bounded_id(value):
    """Return value if it is a short safe ID, else a stable hash tag."""
    text = str(value or "")
    if _ID_RE.match(text):
        return text
    digest = hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()
    return f"h:{digest[:16]}"


def bounded_ids(values, cap=20):
    return [bounded_id(v) for v in list(values or [])[:cap]]


EFFECT_NAMESPACE = uuid.uuid5(
    uuid.NAMESPACE_DNS, "kanso-relay.adapter-effect"
)
JOURNAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
JOURNAL_MAX_COMPLETED = 1000
JOURNAL_COMPACT_LINES = 2000
JOURNAL_COMPACT_BYTES = 8 * 1024 * 1024


def effect_key(message_id):
    """Deterministic UUIDv5 idempotency key for one message.

    Relay MCP requires idempotencyKey to be a UUID, so the stable
    per-message effect key is a name-based UUID, never a prefixed
    digest string.
    """
    return str(uuid.uuid5(EFFECT_NAMESPACE, str(message_id)))


def now_ms():
    return int(time.time() * 1000)


def _fsync_dir(path):
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def append_fsync(path, record):
    """Append one JSON record and fsync file + directory."""
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    line = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(line + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    _fsync_dir(path.parent)


def atomic_write_json(path, record):
    """Write JSON via tmp file + rename + fsync (no torn markers)."""
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(json.dumps(record, ensure_ascii=False))
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)
    _fsync_dir(path.parent)


def read_journal(state):
    """Fold journal events into per-message state.

    Returns {message_id: {message, batch_id, entry_id, completed,
    result, route, reply_target, reply_route, trust, disposition,
    quarantine}}. Unparseable lines are skipped
    and counted in the returned state's sibling key via journal_stats().
    """
    journal = pathlib.Path(state) / "journal.jsonl"
    folded = {}
    if not journal.exists():
        return folded
    for line in journal.read_text(encoding="utf-8").splitlines():
        try:
            event = json.loads(line)
            kind = event["event"]
            message = event.get("message") or {}
            mid = event.get("message_id") or message.get("id")
            if not mid:
                continue
        except (ValueError, KeyError, AttributeError):
            continue  # torn tail: never durable, never ACKed
        slot = folded.setdefault(mid, {"completed": False})
        if kind == "claimed":
            slot.update(
                message=message,
                batch_id=event.get("batch_id"),
                entry_id=event.get("entry_id"),
                route=event.get("route"),
                reply_target=event.get("reply_target"),
                reply_route=event.get("reply_route"),
                trust=event.get("trust"),
                disposition=event.get("disposition"),
                reason_code=event.get("reason_code"),
                quarantine=event.get("quarantine"),
                claimed_ts_ms=event.get("ts_ms"),
            )
        elif kind in ("completed", "no_effect"):
            slot["completed"] = True
            slot["result"] = event.get("result") or kind
            slot["completed_ts_ms"] = event.get("ts_ms")
            for key in ("trust", "disposition", "reason_code",
                        "quarantine", "relay_reported"):
                if event.get(key) is not None:
                    slot[key] = event[key]
            if event.get("batch_id"):
                slot["batch_id"] = event["batch_id"]
            if event.get("entry_id"):
                slot["entry_id"] = event["entry_id"]
    return folded


def journal_stats(state):
    journal = pathlib.Path(state) / "journal.jsonl"
    total = torn = 0
    if journal.exists():
        for line in journal.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            total += 1
            try:
                json.loads(line)
            except ValueError:
                torn += 1
    size = journal.stat().st_size if journal.exists() else 0
    return {"journal_lines": total, "journal_torn_lines": torn,
            "journal_bytes": size}


def compact_journal(state, now=None, retention_ms=JOURNAL_RETENTION_MS,
                    max_completed=JOURNAL_MAX_COMPLETED):
    """Bound journal growth without losing dedupe/resume state.

    Incomplete messages keep their latest `claimed` event so
    redelivery can resume them (full content for trusted work;
    metadata-only for a non-terminal quarantine record, which is
    never retention-pruned while redelivery can still occur).
    Completed messages are reduced to content-free tombstones,
    kept for at most `retention_ms` and at most the newest
    `max_completed` entries; older tombstones are dropped, which
    bounds the dedupe window explicitly. Torn lines (never durable,
    never ACKed) are dropped. Rewrite is tmp + fsync + rename +
    directory fsync, mode 600.
    """
    state = pathlib.Path(state)
    journal = state / "journal.jsonl"
    if not journal.exists():
        return {"compacted": False, "before_lines": 0, "after_lines": 0}
    now = now_ms() if now is None else int(now)
    claimed, completed, torn, before = {}, {}, 0, 0
    for line in journal.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        before += 1
        try:
            event = json.loads(line)
            mid = event["message_id"]
            kind = event["event"]
        except (ValueError, KeyError, TypeError):
            torn += 1
            continue
        if kind == "claimed":
            claimed[mid] = event
        elif kind in ("completed", "no_effect"):
            completed[mid] = event
    retained = []
    incomplete = 0
    for mid, event in claimed.items():
        if mid not in completed:
            retained.append(event)
            incomplete += 1
    fresh = [
        event for event in completed.values()
        if isinstance(event.get("ts_ms"), int)
        and now - event["ts_ms"] <= retention_ms
    ]
    fresh.sort(key=lambda e: e["ts_ms"], reverse=True)
    kept = fresh[:max(0, int(max_completed))]
    for event in kept:
        tombstone = {
            "event": "completed", "ts_ms": event["ts_ms"],
            "message_id": event["message_id"],
            "batch_id": event.get("batch_id"),
            "entry_id": event.get("entry_id"),
            "result": event.get("result") or event["event"],
            "compacted": True,
        }
        # Quarantine tombstones keep only the minimal disposition
        # metadata (ADR-0031); never body/parts/routing content.
        for key in ("trust", "disposition", "reason_code",
                    "quarantine", "relay_reported"):
            if event.get(key) is not None:
                tombstone[key] = event[key]
        retained.append(tombstone)
    retained.sort(key=lambda e: e.get("ts_ms") or 0)
    tmp = state / f".journal.jsonl.tmp-{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        for event in retained:
            handle.write(json.dumps(
                event, ensure_ascii=False, separators=(",", ":")) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(tmp, 0o600)
    os.replace(tmp, journal)
    _fsync_dir(state)
    return {
        "compacted": True, "before_lines": before,
        "after_lines": len(retained), "incomplete_kept": incomplete,
        "tombstones_kept": len(kept),
        "completed_dropped": len(completed) - len(kept),
        "torn_dropped": torn,
        "journal_bytes": journal.stat().st_size,
    }


def maybe_compact_journal(state, now=None, retention_ms=JOURNAL_RETENTION_MS,
                          max_completed=JOURNAL_MAX_COMPLETED,
                          compact_lines=JOURNAL_COMPACT_LINES,
                          compact_bytes=JOURNAL_COMPACT_BYTES):
    """Compact only past the line/byte thresholds; else return None."""
    stats = journal_stats(state)
    if (stats["journal_lines"] <= compact_lines
            and stats["journal_bytes"] <= compact_bytes):
        return None
    return compact_journal(
        state, now=now, retention_ms=retention_ms,
        max_completed=max_completed)


def metric(state, event, result, counts=None, timings=None,
           batch_id=None, message_ids=None, error=None):
    """Append one bounded metrics line. No content, no secrets."""
    record = {
        "ts_ms": now_ms(),
        "event": bounded_id(event),
        "result": result if result in RESULTS else "error",
        "counts": {
            bounded_id(k): int(v)
            for k, v in (counts or {}).items()
            if isinstance(v, (int, float))
        },
        "timings_ms": {
            bounded_id(k): int(v)
            for k, v in (timings or {}).items()
            if isinstance(v, (int, float))
        },
    }
    if batch_id:
        record["batch_id"] = bounded_id(batch_id)
    if message_ids:
        record["message_ids"] = bounded_ids(message_ids)
    if error is not None:
        record["error_class"] = bounded_id(type(error).__name__)
    append_fsync(pathlib.Path(state) / "metrics.jsonl", record)
    return record


def write_busy(state, batch_id, pid, progress_ms=None):
    stamp = progress_ms or now_ms()
    atomic_write_json(
        pathlib.Path(state) / "busy.json",
        {
            "batch_id": bounded_id(batch_id),
            "pid": int(pid),
            "worker_start_ms": stamp,
            "heartbeat_ms": stamp,
            "progress_ms": stamp,
        },
    )


def read_busy(state):
    try:
        data = json.loads(
            (pathlib.Path(state) / "busy.json").read_text("utf-8")
        )
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


def touch_busy(state, batch_id=None, progress=False):
    busy = read_busy(state)
    if not busy:
        return False
    if batch_id and busy.get("batch_id") != bounded_id(batch_id):
        return False
    busy["heartbeat_ms"] = now_ms()
    if progress:
        busy["progress_ms"] = busy["heartbeat_ms"]
    atomic_write_json(pathlib.Path(state) / "busy.json", busy)
    return True


def clear_busy(state, batch_id=None):
    busy = read_busy(state)
    if busy and batch_id and busy.get("batch_id") != bounded_id(batch_id):
        return False
    try:
        (pathlib.Path(state) / "busy.json").unlink()
    except OSError:
        return False
    _fsync_dir(pathlib.Path(state))
    return True
