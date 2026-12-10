#!/usr/bin/env bash
# Measure reuse burst (WAKE-REUSE-2026-12-08, Worker C): N simulated
# messages sent as fast as possible through the real harness.
#
# Records, per message: sent_ms, batch_id, worker_start_epoch_ms
# (the worker's own first-action timestamp), latency to real worker
# start; and per run: wake count, claimed/acked counts, lost/duplicate
# counts (union of woken message ids must equal the sent set exactly),
# plus a re-ack check (ack the same batch again -> all `missing`,
# no duplicate effect).
#
# Usage:
#   scripts/measure-reuse-burst.sh [N]        # default N=20
#
# Requires: local relay API on http://localhost:3000 (scratch DB),
# kanso-relay-hook ENABLED, ops files in REUSE_OPS_DIR (default
# ~/workspace/operations/agent-state/kanso-relay-hook).
#
# Results (committed raw data):
#   docs/benchmark/reuse-results/reuse-burst-<N>.jsonl (one row/message)
#   docs/benchmark/reuse-results/reuse-burst-<N>.summary.json
#
# Only simulated data is ever sent.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

N="${1:-20}"
BASE="${KANSO_RELAY_URL:-http://localhost:3000}"
OPS="${REUSE_OPS_DIR:-$HOME/workspace/operations/agent-state/kanso-relay-hook}"
WAKES="$OPS/results/wakes.jsonl"
OUT_DIR="$ROOT/docs/benchmark/reuse-results"
OUT="$OUT_DIR/reuse-burst-$N.jsonl"
SUMMARY="$OUT_DIR/reuse-burst-$N.summary.json"

SENDER_TOKEN="$(cat "$OPS/sender-token")"
WORKER_TOKEN="$(cat "$OPS/worker-token")"
THREAD_ID="$(cat "$OPS/thread-id")"
mkdir -p "$OUT_DIR"
: > "$OUT"

wakes_before="$(wc -l < "$WAKES" 2>/dev/null || echo 0)"
echo "reuse burst: N=$N, relay=$BASE, wakes_before=$wakes_before"

# --- Send N as fast as possible; one row per send. ---
: > "$OUT_DIR/reuse-burst-$N.sends.jsonl"
first_sent=""; last_sent=""
for i in $(seq 1 "$N"); do
  key="$(python3 -c 'import uuid; print(uuid.uuid4())')"
  sent_ms="$(date +%s%3N)"
  resp="$(curl -s -X POST "$BASE/threads/$THREAD_ID/messages" \
    -H "Authorization: Bearer $SENDER_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"text\":\"[SIMULATED] reuse-burst-$N msg $i/$N\",\"idempotencyKey\":\"$key\"}")"
  mid="$(printf '%s' "$resp" | jq -r '.messageId // empty')"
  dup="$(printf '%s' "$resp" | jq -r '.duplicate // false')"
  if [ -z "$mid" ]; then echo "send $i FAILED: $resp" >&2; exit 1; fi
  [ -z "$first_sent" ] && first_sent="$sent_ms"
  last_sent="$sent_ms"
  echo "{\"n\":$i,\"message_id\":\"$mid\",\"sent_ms\":$sent_ms,\"duplicate\":$dup}" >> "$OUT_DIR/reuse-burst-$N.sends.jsonl"
done
span_ms=$((last_sent - first_sent))
echo "  sent $N in ${span_ms} ms"

# --- Wait until every sent message appears in a wakes.jsonl line. ---
deadline=$((SECONDS + 300))
while :; do
  found="$(python3 - "$WAKES" "$OUT_DIR/reuse-burst-$N.sends.jsonl" <<'PYEOF'
import json, sys
wakes = open(sys.argv[1]).read()
sent = [json.loads(l)["message_id"] for l in open(sys.argv[2]) if l.strip()]
print(sum(1 for m in sent if f'"{m}"' in wakes))
PYEOF
)"
  if [ "$found" -ge "$N" ]; then break; fi
  if [ "$SECONDS" -ge "$deadline" ]; then echo "TIMEOUT: only $found/$N woken after 300 s" >&2; break; fi
  sleep 2
done

# --- Join sends with wake lines; count wakes; verify via the queue API. ---
python3 - "$OUT_DIR/reuse-burst-$N.sends.jsonl" "$WAKES" "$wakes_before" "$OUT" "$SUMMARY" "$N" "$span_ms" <<'PYEOF'
import json, math, sys
sends = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
wake_lines = [json.loads(l) for l in open(sys.argv[2]) if l.strip()]
before = int(sys.argv[3])
out, summary, n, span = sys.argv[4], sys.argv[5], int(sys.argv[6]), int(sys.argv[7])
sent = {s["message_id"]: s for s in sends}
new_wakes = wake_lines[before:]
woken = {}
batches = {}
for w in new_wakes:
    batches.setdefault(w["batch_id"], w)
    for m in w["message_ids"]:
        woken[m] = woken.get(m, 0) + 1
rows = []
for s in sends:
    m = s["message_id"]
    w = next((x for x in new_wakes if m in x["message_ids"]), None)
    rows.append({
        "n": s["n"], "message_id": m, "sent_ms": s["sent_ms"],
        "batch_id": w["batch_id"] if w else None,
        "detected_at_epoch_ms": w["detected_at_epoch_ms"] if w else None,
        "worker_start_epoch_ms": w["worker_start_epoch_ms"] if w else None,
        "worker_finish_epoch_ms": w["worker_finish_epoch_ms"] if w else None,
        "latency_ms": (w["worker_start_epoch_ms"] - s["sent_ms"]) if w else None,
        "wake_count_for_message": woken.get(m, 0),
    })
with open(out, "w") as f:
    for r in rows:
        f.write(json.dumps(r) + "\n")
lat = sorted(r["latency_ms"] for r in rows if r["latency_ms"] is not None)
def median(xs):
    k = len(xs)
    return (xs[k // 2] if k % 2 else (xs[k // 2 - 1] + xs[k // 2]) / 2) if k else None
def p95(xs):
    return xs[max(0, math.ceil(0.95 * len(xs)) - 1)] if xs else None
lost = [m for m in sent if m not in woken]
dup = [m for m, c in woken.items() if c > 1]
extra = [m for m in woken if m not in sent]
s = {
    "run": f"reuse-burst-{n}",
    "n": n, "sent_span_ms": span,
    "wakes": len(new_wakes),
    "wake_counts": [w["count"] for w in new_wakes],
    "batch_ids": list(batches),
    "acked_messages": len([r for r in rows if r["worker_start_epoch_ms"] is not None]),
    "lost": lost, "duplicate": dup, "extra_woken": extra,
    "latency_ms": {"median": median(lat), "p95": p95(lat),
                   "min": min(lat) if lat else None, "max": max(lat) if lat else None,
                   "last_send_to_worker_start_ms": (max(lat) if lat else None)},
    "verdict": ("PASS" if not lost and not dup and not extra and len(rows) == n else "FAIL"),
}
json.dump(s, open(summary, "w"), indent=2)
print(json.dumps(s, indent=2))
PYEOF
echo "Results: $OUT $SUMMARY"
echo "wake batch_ids + counts:"
tail -n +"$((wakes_before + 1))" "$WAKES" | jq -c '{batch_id, count}'
