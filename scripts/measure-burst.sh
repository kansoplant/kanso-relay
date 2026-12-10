#!/usr/bin/env bash
# Measure M3 burst (A3/A4): 5 messages in ~1 s → exactly 1 wake.
#
# Usage:
#   scripts/measure-burst.sh
#
# Runs the m3-burst e2e suite in REAL mode (M3_REAL_MODE=1): 5 sends
# as fast as the API allows, the hook loop wakes once with one batch
# of 5, the worker reads the batch via MCP inbox and acks it over
# REST. Asserts exactly 1 wake (A4) and, in real mode, last message's
# worker start ≤ 180 s (A3). Results:
# apps/api/test/m3-results/m3-burst.jsonl + m3-burst.summary.json.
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

echo "M3 burst measurement: 5 in ~1 s → exactly 1 wake (A4), last start ≤ 180 s (A3)"
env -u DATABASE_URL \
  M3_REAL_MODE=1 \
  M3_JEST_TIMEOUT_MS=300000 \
  pnpm test:e2e m3-burst

echo
echo "Results:"
echo "  apps/api/test/m3-results/m3-burst.jsonl"
echo "  apps/api/test/m3-results/m3-burst.summary.json"
