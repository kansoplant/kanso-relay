#!/usr/bin/env bash
# Measure M3 idle (A1): empty inbox for 10 minutes → 0 wakes.
#
# Usage:
#   scripts/measure-idle.sh
#
# Runs the m3-idle e2e suite in REAL mode: the hook runs --loop on
# the real 10 s cadence for 10 minutes (~60 empty polls), asserting
# 0 wakes. THIS RUN TAKES ~10 MINUTES by design — do not shorten it
# and claim A1. (A short wiring check is: pnpm test:e2e m3-idle —
# 3 back-to-back --once polls; that proves the mechanism only,
# never A1.) Result: apps/api/test/m3-results/m3-idle.summary.json.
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

echo "M3 idle measurement: 60 polls × 10 s = 10 min, expecting 0 wakes (A1). This takes ~10 minutes."
env -u DATABASE_URL \
  M3_REAL_MODE=1 \
  M3_IDLE_MINUTES=10 \
  M3_JEST_TIMEOUT_MS=660000 \
  pnpm test:e2e m3-idle

echo
echo "Result:"
echo "  apps/api/test/m3-results/m3-idle.summary.json"
