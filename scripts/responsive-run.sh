#!/usr/bin/env bash
# KANSO Relay — responsive dashboard check driver (M5 follow-up).
#
# Boots the real stack on a scratch PostgreSQL database
# (`kanso_relay_responsive`, dropped afterwards) with simulated
# operational-scale data (10 agents, 20 threads, 120 messages — see
# `scripts/responsive-seed.mjs`; step 5b then moves one pending queue
# entry to dead-letter so that table is exercised with a row), builds
# `vite preview`, and runs the real-browser check
# (`scripts/responsive-check.mjs`, Playwright + Chromium) at five
# viewports. All data is simulated; no real agent messages.
#
# Playwright is NOT a repo dependency yet: `pnpm add -D playwright`
# fails on this VM with the known EPERM chown error when pnpm rewrites
# `pnpm-lock.yaml` (see docs/benchmark/milestone-5-responsive.md).
# The driver therefore uses an out-of-repo install by default:
#   /tmp/kanso-relay-responsive-tools/node_modules/playwright
# (installed once with `npm install playwright` +
# `npx playwright install chromium` in that dir). Override with
# PLAYWRIGHT_MODULE=/path/to/playwright. Once the devDependency lands
# in the repo, the check script resolves it from node_modules instead.
#
# Usage:
#   bash scripts/responsive-run.sh [--keep-db]
#     --keep-db  do not drop the scratch database afterwards (debugging)
#
# Outputs (committed as evidence):
#   docs/benchmark/responsive/<viewport>/<page>.png   screenshots
#   docs/benchmark/responsive/results.json            machine-readable results
# Transient state (NOT in the repo): $WORK (~/.cache/kanso-relay-responsive)
#   — admin token (mode 600), API/preview logs, pids.
#
# Exit 0 = every viewport x page passed; 1 = at least one FAIL.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

KEEP_DB=0
[[ "${1:-}" == "--keep-db" ]] && KEEP_DB=1

DB="kanso_relay_responsive"
API_PORT=3101
WEB_PORT=4173
API_URL="http://localhost:$API_PORT"
WEB_URL="http://localhost:$WEB_PORT"
WORK="$HOME/.cache/kanso-relay-responsive"
RUN_LOG="$WORK/responsive-run.log"
mkdir -p "$WORK/token" "$ROOT/docs/benchmark/responsive"
chmod 700 "$WORK" "$WORK/token"
: > "$RUN_LOG"

DB_PASS="$(grep -E '^DATABASE_PASSWORD=' "$ROOT/.env.example" | head -n 1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
[ -n "$DB_PASS" ] || { echo "driver: cannot read DATABASE_PASSWORD from .env.example" >&2; exit 2; }
MASTER_KEY="$(openssl rand -hex 32)"
PLAYWRIGHT_MODULE="${PLAYWRIGHT_MODULE:-/tmp/kanso-relay-responsive-tools/node_modules/playwright}"

log() { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*" | tee -a "$RUN_LOG"; }
psql_db() { # psql_db <db> <sql>
  PGPASSWORD="$DB_PASS" psql -h localhost -U kanso_relay -d "$1" -v ON_ERROR_STOP=1 -tAc "$2"
}
uuid() { cat /proc/sys/kernel/random/uuid; }

API_PID_FILE="$WORK/api.pid"
WEB_PID_FILE="$WORK/web.pid"
cleanup() {
  for f in "$API_PID_FILE" "$WEB_PID_FILE"; do
    if [ -f "$f" ]; then
      local pid; pid="$(cat "$f" 2>/dev/null || true)"
      [ -n "$pid" ] && kill "$pid" 2>/dev/null || true
      sleep 0.5
      [ -n "$pid" ] && kill -9 "$pid" 2>/dev/null || true
      rm -f "$f"
    fi
  done
  if [ "$KEEP_DB" = 0 ]; then
    psql_db postgres "DROP DATABASE IF EXISTS \"$DB\";" >/dev/null 2>&1 || true
    log "cleanup: scratch database $DB dropped"
  else
    log "cleanup: scratch database $DB kept (--keep-db)"
  fi
}
trap cleanup EXIT

wait_for() { # wait_for <name> <url> — up to ~60 s
  for _ in $(seq 1 120); do
    curl -sf "$2" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  log "$1 did not become ready at $2"
  return 1
}

log "step 1/7: building API + web (VITE_API_URL=$API_URL)"
pnpm --filter @kanso-relay/api build >>"$RUN_LOG" 2>&1 \
  || { log "api build FAILED"; exit 1; }
VITE_API_URL="$API_URL" pnpm --filter @kanso-relay/web build >>"$RUN_LOG" 2>&1 \
  || { log "web build FAILED"; exit 1; }

log "step 2/7: creating scratch database $DB + running migrations"
psql_db postgres "DROP DATABASE IF EXISTS \"$DB\";" >/dev/null
psql_db postgres "CREATE DATABASE \"$DB\" OWNER kanso_relay;" >/dev/null
env -i PATH="$PATH" HOME="$HOME" \
  DATABASE_HOST=localhost DATABASE_PORT=5432 \
  DATABASE_USER=kanso_relay DATABASE_PASSWORD="$DB_PASS" \
  DATABASE_NAME="$DB" \
  pnpm --filter @kanso-relay/api migration:run >>"$RUN_LOG" 2>&1 \
  || { log "migrations FAILED"; exit 1; }

log "step 3/7: seeding admin agent (bootstrap via SQL; bulk data via REST later)"
node -e "
const { generateAgentToken, hashAgentToken, agentTokenPrefix } = require('./apps/api/dist/auth/token.util.js');
const fs = require('fs');
const t = generateAgentToken();
fs.writeFileSync(process.env.TOKEN_FILE, t, { mode: 0o600 });
fs.writeFileSync(process.env.TOKEN_FILE + '.json',
  JSON.stringify({ hash: hashAgentToken(t), prefix: agentTokenPrefix(t) }), { mode: 0o600 });
" TOKEN_FILE="$WORK/token/admin.txt"
ADMIN_HASH="$(jq -r '.hash' "$WORK/token/admin.txt.json")"
ADMIN_PREFIX="$(jq -r '.prefix' "$WORK/token/admin.txt.json")"
ADMIN_ID="$(psql_db "$DB" "INSERT INTO agents (handle, display_name, status) VALUES ('muse-hanah','Hanah — Chief Agent','active') RETURNING id;" | head -n 1 | tr -d '[:space:]')"
psql_db "$DB" "INSERT INTO agent_tokens (agent_id, token_hash, token_prefix, scope) VALUES ('$ADMIN_ID','$ADMIN_HASH','$ADMIN_PREFIX','admin');" >/dev/null
log "step 3/7: admin agent seeded (token in $WORK/token/admin.txt, mode 600)"

log "step 4/7: starting API on port $API_PORT"
(cd "$ROOT/apps/api" && exec env -i PATH="$PATH" HOME="$HOME" \
  PORT="$API_PORT" NODE_ENV=development APP_VERSION=0.1.0 \
  DATABASE_HOST=localhost DATABASE_PORT=5432 \
  DATABASE_USER=kanso_relay DATABASE_PASSWORD="$DB_PASS" \
  DATABASE_NAME="$DB" MASTER_KEY="$MASTER_KEY" \
  CORS_ORIGINS="http://localhost:$WEB_PORT" \
  nohup node dist/main.js >"$WORK/api.log" 2>&1 & echo $! >"$API_PID_FILE")
wait_for "API" "$API_URL/health" || { log "API log:"; tail -n 30 "$WORK/api.log"; exit 1; }
log "step 4/7: API healthy: $(curl -s "$API_URL/health")"

log "step 5/7: seeding simulated data via REST (10 agents, 20 threads, 120 messages + 5 viewport admin tokens)"
API_URL="$API_URL" ADMIN_TOKEN="$(cat "$WORK/token/admin.txt")" \
  ADMIN_TOKENS_FILE="$WORK/token/viewport-admins.txt" \
  node scripts/responsive-seed.mjs | tee -a "$RUN_LOG" \
  || { log "seed FAILED"; exit 1; }

log "step 5b/7: seeding one dead-letter entry for the visual check"
# Direct-SQL simulation of a dead-lettered entry (the real path —
# 5 failed claims — is covered by queue.service.spec.ts + e2e; this
# only shapes one row the way the real path leaves it, so the
# dashboard's dead-letter table is exercised with a row instead of
# only its empty state). Pending goes 186 -> 185, dead-letter 0 -> 1.
DL_ID="$(psql_db "$DB" "UPDATE queue_entries SET status='dead_letter', attempt_count=5 WHERE id = (SELECT id FROM queue_entries WHERE status='pending' ORDER BY created_at LIMIT 1) RETURNING message_id;" | head -n 1 | tr -d '[:space:]')"
[ -n "$DL_ID" ] || { log "dead-letter seed FAILED (no pending entry)"; exit 1; }
log "step 5b/7: dead-letter entry seeded for message $DL_ID"

log "step 6/7: starting vite preview on port $WEB_PORT"
# Run the pnpm .bin shim directly (it is a shell script, not JS, so
# it must not be invoked via `node`); the recorded pid IS the server.
(cd "$ROOT/apps/web" && exec env -i PATH="$PATH" HOME="$HOME" \
  nohup ./node_modules/.bin/vite preview --port "$WEB_PORT" --strictPort >"$WORK/web.log" 2>&1 & echo $! >"$WEB_PID_FILE")
wait_for "web preview" "$WEB_URL/" || { log "web log:"; tail -n 30 "$WORK/web.log"; exit 1; }

log "step 7/7: running Playwright responsive check (one admin token per viewport)"
set +e
WEB_URL="$WEB_URL" ADMIN_TOKENS="$(paste -sd, "$WORK/token/viewport-admins.txt")" \
  PLAYWRIGHT_MODULE="$PLAYWRIGHT_MODULE" \
  node scripts/responsive-check.mjs --out docs/benchmark/responsive 2>&1 | tee -a "$RUN_LOG"
CHECK_EXIT=${PIPESTATUS[0]}
set -e
if [ "$CHECK_EXIT" = 0 ]; then
  log "RESULT: PASS — all viewports x pages passed"
else
  log "RESULT: FAIL — see docs/benchmark/responsive/results.json and $RUN_LOG"
fi
exit "$CHECK_EXIT"
