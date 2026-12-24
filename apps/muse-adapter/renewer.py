#!/usr/bin/env python3
"""Auto lease-renewal heartbeat while a worker processes a batch.

Started detached by claim_journal_ack.py right after a claim that
has messages to process (the 300 s lease runs from claim time).
Renews POST /queue/renew {batchId} every KANSO_RENEW_INTERVAL_SECS
(default 100 s) up to KANSO_RENEW_MAX (default 9, one under the
server cap of 10), so a long worker turn never loses its batch.

Fail-safe stops — the lease then expires and the batch redelivers,
nothing is ACKed by this process, ever:
- the batch is done (busy marker cleared / another batch took over)
- no worker progress heartbeat for KANSO_PROGRESS_TTL_SECS
  (worker presumed dead; bounded hold instead of ~55 min)
- a renew call fails (expired lease, cap, unreachable)
- the renewal budget is exhausted

Every outcome is one bounded metrics line: counts, timings,
result enum, bounded batch id. No content, no token, no free text.
"""
import argparse
import json
import os
import pathlib
import subprocess
import sys
import time

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import adapter_state as st  # noqa: E402
import config  # noqa: E402


def renew_once(req, state, batch_id):
    """One renew call. Returns the server result dict."""
    started = st.now_ms()
    try:
        result = req("POST", "/queue/renew", {"batchId": batch_id})
    except Exception as error:
        st.metric(state, "renew", "renew_failed",
                  timings={"renew": st.now_ms() - started},
                  batch_id=batch_id, error=error)
        raise
    renewed = result.get("renewed") or []
    st.metric(
        state, "renew", "renewed",
        counts={"renewed": len(renewed),
                "not_renewable": len(result.get("notRenewable") or [])},
        timings={"renew": st.now_ms() - started},
        batch_id=batch_id,
    )
    st.touch_busy(state, batch_id)
    return result


def run_renewer(req, state, batch_id, interval_secs=None,
                max_renewals=None, progress_ttl_secs=None,
                sleep=time.sleep, now_ms=st.now_ms):
    """Renew loop with injected clock/sleep for stub tests.

    Returns {result, renewals} where result is one of done,
    progress_stale, renew_failed, budget_exhausted.
    """
    interval = interval_secs or config.renew_interval_secs()
    budget = config.renew_max() if max_renewals is None else max_renewals
    ttl_ms = (progress_ttl_secs or config.progress_ttl_secs()) * 1000
    renewals = 0
    while renewals < budget:
        # Sleep in short slices so completion stops us promptly.
        waited = 0.0
        while waited < interval:
            step = min(1.0, interval - waited)
            sleep(step)
            waited += step
            busy = st.read_busy(state)
            if not busy or busy.get("batch_id") != st.bounded_id(batch_id):
                return {"result": "done", "renewals": renewals}
        busy = st.read_busy(state)
        if not busy or busy.get("batch_id") != st.bounded_id(batch_id):
            return {"result": "done", "renewals": renewals}
        progress = busy.get("progress_ms") or busy.get("worker_start_ms") or 0
        if now_ms() - int(progress) > ttl_ms:
            st.metric(state, "renew", "progress_stale",
                      counts={"renewals": renewals}, batch_id=batch_id)
            return {"result": "progress_stale", "renewals": renewals}
        try:
            renew_once(req, state, batch_id)
        except Exception:
            return {"result": "renew_failed", "renewals": renewals}
        renewals += 1
    st.metric(state, "renew", "renew_failed",
              counts={"renewals": renewals}, batch_id=batch_id)
    return {"result": "budget_exhausted", "renewals": renewals}


def spawn_renewer(state, batch_id):
    """Start the detached renewer; return its PID or None.

    The renewer owns the busy-marker PID: while it lives and its
    heartbeat is fresh the hook defers; a dead PID plus a stale
    heartbeat is how the hook detects a crashed worker.
    """
    script = pathlib.Path(__file__).resolve()
    try:
        proc = subprocess.Popen(
            [sys.executable, str(script), "--batch-id", str(batch_id),
             "--state-dir", str(state)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
    except OSError:
        return None
    return proc.pid


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--batch-id", required=True)
    parser.add_argument("--state-dir", default=None)
    args = parser.parse_args(argv)
    state = (
        pathlib.Path(args.state_dir).expanduser()
        if args.state_dir else config.state_dir()
    )
    # Record our PID in the busy marker (atomic) before looping.
    busy = st.read_busy(state)
    if busy and busy.get("batch_id") == st.bounded_id(args.batch_id):
        busy["pid"] = os.getpid()
        st.atomic_write_json(state / "busy.json", busy)
    from claim_journal_ack import make_req  # local: avoids a cycle

    outcome = run_renewer(make_req(), state, args.batch_id)
    print(json.dumps(outcome))
    return 0 if outcome["result"] in ("done", "progress_stale") else 1


if __name__ == "__main__":
    sys.exit(main())
