#!/usr/bin/env bash
# Measure reuse idle cost (WAKE-REUSE-2026-12-08, Worker C; A1): with an
# empty queue and the kanso-relay-hook ENABLED, count wakes over a
# window (must be 0) and count silent polls (must be ~1 per 10 s).
#
# Usage:
#   scripts/measure-reuse-idle.sh [MINUTES]   # default 10
#
# Evidence: wakes.jsonl line count before/after (worker-side), plus the
# harness invocation log ~/hooks/logs/kanso-relay-hook.jsonl entries
# whose started_at_ms falls inside the window (harness-side).
#
# Results (committed raw data):
#   docs/benchmark/reuse-results/reuse-idle.summary.json
#
# Sends nothing. Only simulated data is ever involved (none here).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

MINUTES="${1:-10}"
OPS="${REUSE_OPS_DIR:-$HOME/workspace/operations/agent-state/kanso-relay-hook}"
WAKES="$OPS/results/wakes.jsonl"
HOOK_LOG="$HOME/hooks/logs/kanso-relay-hook.jsonl"
OUT_DIR="$ROOT/docs/benchmark/reuse-results"
SUMMARY="$OUT_DIR/reuse-idle.summary.json"
mkdir -p "$OUT_DIR"

start_ms="$(date +%s%3N)"
wakes_before="$(wc -l < "$WAKES" 2>/dev/null || echo 0)"
echo "reuse idle: ${MINUTES} min from $start_ms, wakes_before=$wakes_before"
sleep $((MINUTES * 60))
end_ms="$(date +%s%3N)"
wakes_after="$(wc -l < "$WAKES" 2>/dev/null || echo 0)"

python3 - "$HOOK_LOG" "$SUMMARY" "$start_ms" "$end_ms" "$wakes_before" "$wakes_after" "$MINUTES" <<'PYEOF'
import json, sys
log_path, summary, start, end = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
wb, wa, minutes = int(sys.argv[5]), int(sys.argv[6]), int(sys.argv[7])
entries = []
try:
    entries = [json.loads(l) for l in open(log_path) if l.strip()]
except FileNotFoundError:
    entries = []
window = [e for e in entries if start <= e.get("started_at_ms", 0) < end]
silent = [e for e in window if e.get("outcome") == "silent"]
wakes = [e for e in window if e.get("outcome") == "wake"]
reasons = {}
for e in silent:
    reasons[e.get("reason", "?")] = reasons.get(e.get("reason", "?"), 0) + 1
s = {
    "run": "reuse-idle",
    "minutes": minutes,
    "duration_ms": end - start,
    "wakes_jsonl_before": wb, "wakes_jsonl_after": wa,
    "new_worker_wakes": wa - wb,
    "hook_polls_in_window": len(window),
    "silent_polls": len(silent),
    "wake_polls": len(wakes),
    "silent_reasons": reasons,
    "verdict": ("PASS" if wa - wb == 0 and len(wakes) == 0 else "FAIL"),
}
json.dump(s, open(summary, "w"), indent=2)
print(json.dumps(s, indent=2))
PYEOF
echo "Result: $SUMMARY"
