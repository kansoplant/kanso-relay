#!/usr/bin/env bash
# Measure M5 burst (A3/A4 extended): N messages in ~1-2 s → wake count,
# per-message send → wake, 0 lost / 0 duplicate.
#
# Usage:
#   scripts/measure-m5-burst.sh [N]     # default N=20; run again with 50
#
# Runs the m5-burst e2e suite in REAL mode (M3_REAL_MODE=1): the hook
# runs --loop on its own 10 s cadence while the burst is sent via MCP,
# handed to the real hook.sh, read via MCP inbox, and acked over REST.
# Results (committed, not gitignored): docs/benchmark/m5-results/
# m5-burst-<N>.jsonl + m5-burst-<N>.summary.json.
#
# Requires PostgreSQL reachable. DATABASE_URL is unset for the run;
# the scratch DB kanso_relay_test is used, never the dev DB.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

N="${1:-20}"
pg_isready -h localhost -q || {
  echo "PostgreSQL is not reachable on localhost:5432. Start it first:" >&2
  echo "  docker compose up -d postgres" >&2
  exit 1
}

echo "M5 burst measurement: N=$N in ~1-2 s, real mode (reference bar A3: last start ≤ 180 s)"
env -u DATABASE_URL \
  M3_REAL_MODE=1 \
  M5_BURST_N="$N" \
  M3_RESULTS_DIR="$ROOT/docs/benchmark/m5-results" \
  M3_JEST_TIMEOUT_MS=300000 \
  pnpm test:e2e m5-burst

echo
echo "Results:"
echo "  docs/benchmark/m5-results/m5-burst-${N}.jsonl"
echo "  docs/benchmark/m5-results/m5-burst-${N}.summary.json"
