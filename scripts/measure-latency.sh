#!/usr/bin/env bash
# Measure M3 latency (NFR-1 / A2): N single messages, real 10 s hook poll.
#
# Usage:
#   scripts/measure-latency.sh [N]        # default N=10
#
# Runs the m3-latency e2e suite in REAL mode (M3_REAL_MODE=1):
# the hook runs --loop on its own 10 s cadence while each message
# is sent via MCP, handed to the real hook.sh, read via MCP inbox,
# and acked over REST. Results: apps/api/test/m3-results/m3-latency.jsonl
# + m3-latency.summary.json (median/p95 send → wake).
#
# Takes roughly N × 10 s + overhead. Requires PostgreSQL reachable.
# DATABASE_URL is unset for the run (test-env.ts also isolates the
# suites); the scratch DB kanso_relay_test is used, never the dev DB.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

N="${1:-10}"
pg_isready -h localhost -q || {
  echo "PostgreSQL is not reachable on localhost:5432. Start it first:" >&2
  echo "  docker compose up -d postgres" >&2
  exit 1
}

echo "M3 latency measurement: N=$N, poll=10 s, real mode (NFR-1: median ≤ 30 s, p95 ≤ 60 s)"
env -u DATABASE_URL \
  M3_REAL_MODE=1 \
  M3_LATENCY_N="$N" \
  M3_JEST_TIMEOUT_MS=900000 \
  pnpm test:e2e m3-latency

echo
echo "Results:"
echo "  apps/api/test/m3-results/m3-latency.jsonl"
echo "  apps/api/test/m3-results/m3-latency.summary.json"
