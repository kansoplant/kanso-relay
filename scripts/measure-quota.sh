#!/usr/bin/env bash
# Measure M3 idle quota (NFR-2): what an empty inbox costs in 10 min.
#
# Usage:
#   scripts/measure-quota.sh
#
# Runs the real 10-minute idle run (see scripts/measure-idle.sh) and
# then prints the counts that ARE measurable — hook polls, wakes, and
# HTTP requests — next to the limit of the measurement.
#
# LIMIT (read before quoting any number from this script):
# Token / AI-worker-turn consumption is NOT measurable here: the
# runtime does not report token usage per run, so no script can count
# tokens for a wake, a poll, or an idle period. What this script CAN
# show is the mechanism NFR-2 rests on: 0 wakes in 10 min means 0
# worker starts, and a worker start is the only thing that consumes
# AI tokens in this design. Each empty poll is one `GET /queue`
# (Bash + curl, no AI call), so the poll count IS the hook's HTTP
# request count. Do NOT present the poll/request counts below as
# token counts, and do NOT estimate tokens from them.
#
# Takes ~10 minutes. Requires PostgreSQL reachable.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

bash "$ROOT/scripts/measure-idle.sh"

SUMMARY="$ROOT/apps/api/test/m3-results/m3-idle.summary.json"
echo
echo "=== M3 idle quota (NFR-2) — measurable counts only ==="
if command -v jq >/dev/null 2>&1; then
  jq '{polls, loop_empty_polls, wakes, harness_http_requests, duration_ms}' "$SUMMARY"
else
  cat "$SUMMARY"
fi
cat <<'EOF'

LIMIT: token consumption is NOT measurable — the runtime reports no
per-run token usage. 0 wakes in 10 min means 0 worker starts (the
only token consumer in this design); that is the NFR-2 evidence this
harness can produce. Poll/request counts above are NOT token counts
and must not be converted into one.
EOF
