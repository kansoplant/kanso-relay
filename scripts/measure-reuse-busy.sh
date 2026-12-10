#!/usr/bin/env bash
# Measure reuse busy-worker behaviour, run 2 (WAKE-REUSE-2026-12-08,
# Worker C): what does the harness do when a second batch arrives while
# the first worker is still running — queue the wake, or spawn a second
# worker in parallel? (ADR-0014 open item.)
#
# Fixes vs run 1: the trigger waits for the FIRST batch-1 wake in the
# harness log (not for "claimed == N", which a split batch can satisfy
# with two batches), and completion waits until EVERY sent message_id
# appears in wakes.jsonl (not a line count). Batch 1 is 30 messages so
# a mid-burst poll is unlikely to split it; if it does split, the
# summary reports every batch-1 wake and the overlap is computed
# against all of them.
#
# Usage:
#   scripts/measure-reuse-busy.sh [RUN]      # default RUN=2
#
# Requires: local relay API on http://localhost:3000 (scratch DB),
# kanso-relay-hook ENABLED, ops files in REUSE_OPS_DIR (default
# ~/workspace/operations/agent-state/kanso-relay-hook).
#
# Results (committed raw data):
#   docs/benchmark/reuse-results/reuse-busy-run<RUN>.jsonl
#   docs/benchmark/reuse-results/reuse-busy-run<RUN>.summary.json
#
# Only simulated data is ever sent.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

RUN="${1:-2}"
BASE="${KANSO_RELAY_URL:-http://localhost:3000}"
OPS="${REUSE_OPS_DIR:-$HOME/workspace/operations/agent-state/kanso-relay-hook}"
WAKES="$OPS/results/wakes.jsonl"
HOOK_LOG="$HOME/hooks/logs/kanso-relay-hook.jsonl"
OUT_DIR="$ROOT/docs/benchmark/reuse-results"
OUT="$OUT_DIR/reuse-busy-run$RUN.jsonl"
SUMMARY="$OUT_DIR/reuse-busy-run$RUN.summary.json"
SENDS="$OUT_DIR/reuse-busy-run$RUN.sends.jsonl"

SENDER_TOKEN="$(cat "$OPS/sender-token")"
WORKER_TOKEN="$(cat "$OPS/worker-token")"
THREAD_ID="$(cat "$OPS/thread-id")"
mkdir -p "$OUT_DIR"
: > "$SENDS"

send_burst() { # count label -> writes rows to $SENDS
  local n="$1" label="$2" i key sent_ms resp mid
  for i in $(seq 1 "$n"); do
    key="$(python3 -c 'import uuid; print(uuid.uuid4())')"
    sent_ms="$(date +%s%3N)"
    resp="$(curl -s -X POST "$BASE/threads/$THREAD_ID/messages" \
      -H "Authorization: Bearer $SENDER_TOKEN" -H 'Content-Type: application/json' \
      -d "{\"text\":\"[SIMULATED] reuse-busy-run$RUN $label msg $i\",\"idempotencyKey\":\"$key\"}")"
    mid="$(printf '%s' "$resp" | jq -r '.messageId // empty')"
    [ -n "$mid" ] || { echo "send $label/$i FAILED: $resp" >&2; exit 1; }
    echo "{\"batch\":\"$label\",\"n\":$i,\"message_id\":\"$mid\",\"sent_ms\":$sent_ms}" >> "$SENDS"
  done
}

hook_log_wake_for() { # message_id -> prints 1 if a hook-log wake covers it
  python3 - "$HOOK_LOG" "$1" <<'PYEOF'
import json, sys
mid = sys.argv[2]
try:
    for l in open(sys.argv[1]):
        e = json.loads(l)
        if e.get("outcome") == "wake" and mid in (e.get("payload", {}).get("message_ids") or []):
            print(1); break
    else:
        print(0)
except FileNotFoundError:
    print(0)
PYEOF
}

wakes_before="$(wc -l < "$WAKES" 2>/dev/null || echo 0)"
echo "reuse busy run$RUN: batch1=30, batch2=3, wakes_before=$wakes_before"
send_burst 30 batch1
first_b1_mid="$(jq -r 'select(.batch=="batch1") | .message_id' "$SENDS" | head -n 1)"
echo "  batch1 sent; waiting for its first wake in the harness log..."
deadline=$((SECONDS + 120))
while :; do
  if [ "$(hook_log_wake_for "$first_b1_mid")" = "1" ]; then break; fi
  if [ "$SECONDS" -ge "$deadline" ]; then echo "TIMEOUT waiting for batch1 wake" >&2; exit 1; fi
  sleep 1
done
wake1_observed_ms="$(date +%s%3N)"
echo "  batch1 wake observed at $wake1_observed_ms; sending batch2 NOW"
send_burst 3 batch2
echo "  batch2 sent; waiting until every sent message appears in wakes.jsonl (up to 400 s)..."
deadline=$((SECONDS + 400))
while :; do
  missing="$(python3 - "$SENDS" "$WAKES" <<'PYEOF'
import json, sys
sent = [json.loads(l)["message_id"] for l in open(sys.argv[1]) if l.strip()]
seen = open(sys.argv[2]).read()
print(sum(1 for m in sent if f'"{m}"' not in seen))
PYEOF
)"
  if [ "$missing" -eq 0 ]; then break; fi
  if [ "$SECONDS" -ge "$deadline" ]; then echo "TIMEOUT: $missing messages never woken" >&2; break; fi
  sleep 2
done

python3 - "$SENDS" "$WAKES" "$wakes_before" "$OUT" "$SUMMARY" "$wake1_observed_ms" "$RUN" <<'PYEOF'
import json, sys
sends = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
wake_lines = [json.loads(l) for l in open(sys.argv[2]) if l.strip()]
before, out, summary = int(sys.argv[3]), sys.argv[4], sys.argv[5]
wake1_ms, run = int(sys.argv[6]), sys.argv[7]
new_wakes = wake_lines[before:]
b1_ids = {s["message_id"] for s in sends if s["batch"] == "batch1"}
b2_ids = {s["message_id"] for s in sends if s["batch"] == "batch2"}
sent = {s["message_id"]: s["sent_ms"] for s in sends}
def row(w):
    first = min(sent[m] for m in w["message_ids"] if m in sent)
    last = max(sent[m] for m in w["message_ids"] if m in sent)
    return {
        "batch_id": w["batch_id"], "count": w["count"],
        "first_sent_ms": first, "last_sent_ms": last,
        "detected_at_epoch_ms": w["detected_at_epoch_ms"],
        "worker_start_epoch_ms": w["worker_start_epoch_ms"],
        "worker_finish_epoch_ms": w["worker_finish_epoch_ms"],
        "last_send_to_worker_start_ms": w["worker_start_epoch_ms"] - last,
        "worker_run_ms": w["worker_finish_epoch_ms"] - w["worker_start_epoch_ms"],
        "acked": len(w["acked"]), "missing": w["missing"],
        "message_ids": w["message_ids"],
    }
b1_wakes = [row(w) for w in new_wakes if set(w["message_ids"]) & b1_ids]
b2_wakes = [row(w) for w in new_wakes if set(w["message_ids"]) & b2_ids]
with open(out, "w") as f:
    for r in b1_wakes + b2_wakes:
        f.write(json.dumps(r) + "\n")
b2 = b2_wakes[0] if b2_wakes else None
overlap = None
mode = "unknown"
if b1_wakes and b2:
    latest_b1_finish = max(w["worker_finish_epoch_ms"] for w in b1_wakes)
    overlap = b2["worker_start_epoch_ms"] - latest_b1_finish
    mode = "parallel" if overlap < 0 else "serialised"
lost = [m for m in sent if not any(m in w["message_ids"] for w in new_wakes)]
s = {
    "run": f"reuse-busy-run{run}",
    "batch1_wakes": [{k: w[k] for k in w if k != "message_ids"} for w in b1_wakes],
    "batch2_wakes": [{k: w[k] for k in w if k != "message_ids"} for w in b2_wakes],
    "batch1_first_wake_observed_ms": wake1_ms,
    "batch2_worker_start_minus_last_batch1_worker_finish_ms": overlap,
    "harness_worker_mode": mode,
    "batch2_last_send_to_worker_start_ms": b2["last_send_to_worker_start_ms"] if b2 else None,
    "lost": lost,
    "verdict": ("PASS" if b1_wakes and b2 and not lost
                and all(w["acked"] == w["count"] for w in b1_wakes + b2_wakes) else "FAIL"),
}
json.dump(s, open(summary, "w"), indent=2)
print(json.dumps(s, indent=2))
PYEOF
echo "Results: $OUT $SUMMARY"
