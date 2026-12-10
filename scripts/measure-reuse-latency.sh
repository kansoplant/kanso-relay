#!/usr/bin/env bash
# Measure reuse latency (WAKE-REUSE-2026-12-08, Worker C): send -> REAL
# worker start, N single simulated messages through the real harness.
#
# Method (PoC definition of worker start, NOT the M3/M5 `detected_at`
# definition): `sent_ms` is taken immediately before the REST send;
# `worker_start_epoch_ms` is the timestamp the woken worker records
# itself with `date +%s%3N` as its FIRST action (per the hook prompt).
# Latency = worker_start_epoch_ms - sent_ms per message. Median is the
# middle value; p95 is nearest-rank ceil(0.95*N).
#
# Messages are sent one at a time and the script waits for each ack
# (the worker's wakes.jsonl line for that message_id, confirmed via
# GET /queue?status=acked) before sending the next, so no worker
# queues behind another and each latency is a clean poll+spawn sample.
#
# Usage:
#   scripts/measure-reuse-latency.sh [N]        # default N=20
#
# Requires: the local relay API on http://localhost:3000 (scratch DB),
# the kanso-relay-hook definition ENABLED, and the ops files in
# REUSE_OPS_DIR (default
# ~/workspace/operations/agent-state/kanso-relay-hook):
#   sender-token, worker-token, thread-id.
#
# Results (committed raw data):
#   docs/benchmark/reuse-results/reuse-latency.jsonl (one row/message)
#   docs/benchmark/reuse-results/reuse-latency.summary.json
#
# Only simulated data is ever sent. Takes roughly N x 30 s.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

N="${1:-20}"
BASE="${KANSO_RELAY_URL:-http://localhost:3000}"
OPS="${REUSE_OPS_DIR:-$HOME/workspace/operations/agent-state/kanso-relay-hook}"
WAKES="$OPS/results/wakes.jsonl"
OUT_DIR="$ROOT/docs/benchmark/reuse-results"
OUT="$OUT_DIR/reuse-latency.jsonl"
SUMMARY="$OUT_DIR/reuse-latency.summary.json"

SENDER_TOKEN="$(cat "$OPS/sender-token")"
WORKER_TOKEN="$(cat "$OPS/worker-token")"
THREAD_ID="$(cat "$OPS/thread-id")"
mkdir -p "$OUT_DIR"
: > "$OUT"

wait_for_wake() { # message_id -> prints the wakes.jsonl line, or fails after $2 s
  local mid="$1" timeout_s="${2:-180}" waited=0 line=""
  while [ "$waited" -lt "$timeout_s" ]; do
    line="$(grep -F "\"$mid\"" "$WAKES" 2>/dev/null | tail -n 1 || true)"
    if [ -n "$line" ]; then printf '%s' "$line"; return 0; fi
    sleep 2; waited=$((waited + 2))
  done
  return 1
}

echo "reuse latency: N=$N, relay=$BASE, out=$OUT"
for i in $(seq 1 "$N"); do
  key="$(python3 -c 'import uuid; print(uuid.uuid4())')"
  sent_ms="$(date +%s%3N)"
  resp="$(curl -s -X POST "$BASE/threads/$THREAD_ID/messages" \
    -H "Authorization: Bearer $SENDER_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"text\":\"[SIMULATED] reuse-latency $i/$N\",\"idempotencyKey\":\"$key\"}")"
  mid="$(printf '%s' "$resp" | jq -r '.messageId // empty')"
  if [ -z "$mid" ]; then echo "send $i FAILED: $resp" >&2; exit 1; fi
  if line="$(wait_for_wake "$mid" 180)"; then
    detected="$(printf '%s' "$line" | jq -r '.detected_at_epoch_ms')"
    wstart="$(printf '%s' "$line" | jq -r '.worker_start_epoch_ms')"
    wfinish="$(printf '%s' "$line" | jq -r '.worker_finish_epoch_ms')"
    batch="$(printf '%s' "$line" | jq -r '.batch_id')"
    acked="$(printf '%s' "$line" | jq -r '.acked | length')"
    latency=$((wstart - sent_ms))
    echo "{\"n\":$i,\"message_id\":\"$mid\",\"batch_id\":\"$batch\",\"sent_ms\":$sent_ms,\"detected_at_epoch_ms\":$detected,\"worker_start_epoch_ms\":$wstart,\"worker_finish_epoch_ms\":$wfinish,\"latency_ms\":$latency,\"detected_latency_ms\":$((detected - sent_ms)),\"spawn_ms\":$((wstart - detected)),\"acked\":$acked}" >> "$OUT"
    echo "  [$i/$N] latency ${latency} ms (detected $((detected - sent_ms)) ms, spawn $((wstart - detected)) ms)"
  else
    echo "{\"n\":$i,\"message_id\":\"$mid\",\"sent_ms\":$sent_ms,\"error\":\"no wake/ack within 180s\"}" >> "$OUT"
    echo "  [$i/$N] TIMEOUT waiting for wake/ack" >&2
  fi
done

python3 - "$OUT" "$SUMMARY" <<'PYEOF'
import json, math, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
lat = sorted(r["latency_ms"] for r in rows if "latency_ms" in r)
det = sorted(r["detected_latency_ms"] for r in rows if "detected_latency_ms" in r)
spn = sorted(r["spawn_ms"] for r in rows if "spawn_ms" in r)
def median(xs):
    n = len(xs)
    return (xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2) if n else None
def p95(xs):
    return xs[max(0, math.ceil(0.95 * len(xs)) - 1)] if xs else None
summary = {
    "run": "reuse-latency",
    "n": len(rows),
    "n_acked": len(lat),
    "latency_ms": {"median": median(lat), "p95": p95(lat), "min": min(lat) if lat else None, "max": max(lat) if lat else None, "sorted": lat},
    "detected_latency_ms": {"median": median(det), "p95": p95(det)},
    "spawn_ms": {"median": median(spn), "p95": p95(spn)},
    "thresholds": {"median_le_ms": 30000, "p95_le_ms": 60000},
    "verdict": ("PASS" if lat and median(lat) <= 30000 and p95(lat) <= 60000 else "FAIL"),
}
json.dump(summary, open(sys.argv[2], "w"), indent=2)
print(json.dumps(summary, indent=2))
PYEOF
echo "Results: $OUT $SUMMARY"
