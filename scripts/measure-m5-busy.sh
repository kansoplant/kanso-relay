#!/usr/bin/env bash
# Measure M5 busy worker (ADR-0011 serialisation): batch 2 arrives while
# the worker for batch 1 still runs (25 s synchronous slow wake).
#
# Usage:
#   scripts/measure-m5-busy.sh
#
# Runs the m5-busy e2e suite in REAL mode (M3_REAL_MODE=1): the hook
# runs --loop on its own 10 s cadence with WAKE_COMMAND set to the
# blocking slow-wake script; a concurrent --once instance must defer
# ("worker busy, deferring poll"); batch 2 must stay pending until
# wake 1 ends, then wake. Takes ~2 minutes. Results (committed, not
# gitignored): docs/benchmark/m5-results/m5-busy.jsonl +
# m5-busy.summary.json.
#
# Requires PostgreSQL reachable. DATABASE_URL is unset for the run;
# the scratch DB kanso_relay_test is used, never the dev DB.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

pg_isready -h localhost -q || {
  echo "PostgreSQL is not reachable on localhost:5432. Start it first:" >&2
  echo "  docker compose up -d postgres" >&2
  exit 1
}

echo "M5 busy-worker measurement: 25 s slow wake, real mode (reference bar A3: batch 2 start ≤ 180 s)"
env -u DATABASE_URL \
  M3_REAL_MODE=1 \
  M5_BUSY_WAKE_SECONDS=25 \
  M3_RESULTS_DIR="$ROOT/docs/benchmark/m5-results" \
  M3_JEST_TIMEOUT_MS=300000 \
  pnpm test:e2e m5-busy

echo
echo "Results:"
echo "  docs/benchmark/m5-results/m5-busy.jsonl"
echo "  docs/benchmark/m5-results/m5-busy.summary.json"
