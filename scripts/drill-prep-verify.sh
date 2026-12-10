#!/usr/bin/env bash
# KANSO Relay — VM Recovery Drill preparation verifier (post-MVP item 2).
#
# Prepares (does NOT run) the real-VM drill:
#   1. Seeds 3 simulated pending messages into the DEV database
#      (kanso_relay_dev) via the real API on port 3102.
#   2. Takes a fresh trial pg_dump of kanso_relay_dev into the trial
#      backup directory (outside the repo; never committed).
#   3. Proves the dump restorable: restores it into a scratch DB and
#      compares row counts + per-table checksums.
#   4. Re-runs the M5 S3 environment-loss simulation on this host
#      (stop PostgreSQL, delete node_modules, move pnpm aside) and
#      verifies scripts/bootstrap-dev.sh restores the environment
#      with the pending queue intact (3 == 3, exact IDs) and the
#      hook + sim worker redelivers exactly those 3 IDs.
#
# This is a SIMULATION on the dev host, not the real-VM drill. The
# real drill needs a fresh host, the GitHub push (item 1), the master
# key from the secret store and Owner approval of
# docs/recovery/vm-replacement-drill-plan.md — none of which this
# script provides or assumes.
#
# All data is simulated (test agents muse-hanah / muse-peter,
# "drill-prep ..." texts). Tokens + the throwaway dev master key live
# only in $WORK (mode 600/700) and are deleted at the end. The script
# touches ONLY kanso_relay_dev and its scratch restore DB
# (kanso_relay_drillprep_restore); it never touches
# kanso_relay_test, kanso_relay_backup_src, or any live data.
#
# Usage: bash scripts/drill-prep-verify.sh
# Exit 0 = every check passed; 1 = at least one FAIL.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

DB="kanso_relay_dev"
RESTORE_DB="kanso_relay_drillprep_restore"
PORT=3102
URL="http://localhost:$PORT"
WORK="$HOME/.cache/kanso-relay-drill-prep"
BACKUP_DIR="$HOME/workspace/operations/agent-state/drill-prep/backups"
LOG_DIR="$HOME/workspace/operations/agent-state/drill-prep/logs"
RUN_LOG="$LOG_DIR/drill-prep-verify-2026-12-08.log"
mkdir -p "$WORK/token" "$WORK/hook" "$BACKUP_DIR" "$LOG_DIR"
chmod 700 "$WORK" "$WORK/token"

DB_PASS="$(grep -E '^DATABASE_PASSWORD=' "$ROOT/.env.example" | head -n 1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
[ -n "$DB_PASS" ] || { echo "driver: cannot read DATABASE_PASSWORD from .env.example" >&2; exit 2; }
MASTER_KEY="$(openssl rand -hex 32)"
printf '%s' "$MASTER_KEY" > "$WORK/master.key"; chmod 600 "$WORK/master.key"

PASS=0; FAIL=0
TS="$(date +%F-%H%M%S)"
BACKUP_FILE="$BACKUP_DIR/backup-dev-$TS.sql"

log() { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*" | tee -a "$RUN_LOG"; }
check() { # check <name> <shell-condition...>
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then log "PASS: $name"; PASS=$((PASS + 1));
  else log "FAIL: $name"; FAIL=$((FAIL + 1)); fi
}
now_ms() { date +%s%3N; }
uuid() { cat /proc/sys/kernel/random/uuid; }
psql_super() { sudo -n -u postgres psql -v ON_ERROR_STOP=1 -tAc "$1"; }
psql_db() { PGPASSWORD="$DB_PASS" psql -w -h localhost -U kanso_relay -d "$1" -v ON_ERROR_STOP=1 -tAc "$2"; }
db_count() { psql_db "$1" "SELECT count(*) FROM $2;"; }
row_counts() { # row_counts <db> -> "table=n ..." (all tables, stable order)
  for t in agents agent_tokens threads thread_members messages queue_entries processed_events audit_logs; do
    printf '%s=%s ' "$t" "$(db_count "$1" "$t")"
  done
}
table_checksums() { # table_checksums <db> -> "table:md5 ..." (id-ordered)
  for t in agents threads messages queue_entries processed_events; do
    printf '%s:' "$t"
    psql_db "$1" "SELECT coalesce(md5(string_agg(x::text, ',' ORDER BY x)), 'empty') FROM (SELECT * FROM $t) s(x);" 2>/dev/null || echo ERR
  done | tr '\n' ' '
}
pending_ids() { psql_db "$1" "SELECT message_id FROM queue_entries WHERE status='pending' ORDER BY message_id;"; }
api_pid_file="$WORK/api.pid"

wait_health() {
  for _ in $(seq 1 60); do curl -sf "$URL/health" >/dev/null 2>&1 && return 0; sleep 0.5; done
  return 1
}
start_api() {
  log "starting API on port $PORT (db $DB)..."
  (cd "$ROOT/apps/api" && exec env -i PATH="$PATH" HOME="$HOME" \
    PORT="$PORT" NODE_ENV=development APP_VERSION=0.1.0 \
    DATABASE_HOST=localhost DATABASE_PORT=5432 \
    DATABASE_USER=kanso_relay DATABASE_PASSWORD="$DB_PASS" \
    DATABASE_NAME="$DB" MASTER_KEY="$MASTER_KEY" \
    nohup node dist/main.js >"$WORK/api.log" 2>&1 & echo $! >"$api_pid_file")
  wait_health && log "API healthy: $(curl -s "$URL/health")"
}
stop_api() {
  if [ -f "$api_pid_file" ]; then
    local pid; pid="$(cat "$api_pid_file")"
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    kill -9 "$pid" 2>/dev/null || true
    rm -f "$api_pid_file"
  fi
}
export DB RESTORE_DB PORT URL WORK DB_PASS
export -f psql_super psql_db db_count
HANAH_TOKEN_FILE="$WORK/token/hanah.txt"
PETER_TOKEN_FILE="$WORK/token/peter.txt"
send_dm() {
  local text="$1" t0 t1 mid
  t0="$(now_ms)"
  mid="$(curl -s -X POST "$URL/threads/$THREAD_ID/messages" \
    -H "Authorization: Bearer $(cat "$HANAH_TOKEN_FILE")" \
    -H 'Content-Type: application/json' \
    -d "{\"text\":\"$text\",\"idempotencyKey\":\"$(uuid)\"}" | jq -r '.messageId // empty')"
  t1="$(now_ms)"
  printf '%s %s\n' "$t0" "$mid"
}
pending_total() {
  curl -s "$URL/queue?status=pending&limit=1" \
    -H "Authorization: Bearer $(cat "$PETER_TOKEN_FILE")" | jq -r '.total // -1'
}

: > "$RUN_LOG"
log "drill-prep verify run — $(date -Iseconds) — db $DB, port $PORT, worktree $ROOT"
log "NOTE: simulation only. The real-VM drill has NOT run and is NOT run by this script."

# --- Setup: build, migrate, seed -------------------------------------------
log "setup: building the API (shared first — the API imports @kanso-relay/shared from its dist)"
pnpm --filter @kanso-relay/shared build >>"$RUN_LOG" 2>&1 \
  && pnpm --filter @kanso-relay/api build >>"$RUN_LOG" 2>&1 || { log "api build FAILED"; exit 1; }
log "setup: running migrations on $DB"
env -i PATH="$PATH" HOME="$HOME" \
  DATABASE_HOST=localhost DATABASE_PORT=5432 \
  DATABASE_USER=kanso_relay DATABASE_PASSWORD="$DB_PASS" \
  DATABASE_NAME="$DB" \
  pnpm --filter @kanso-relay/api migration:run >>"$RUN_LOG" 2>&1 \
  && log "migrations applied" || { log "migrations FAILED"; exit 1; }
log "setup: seeding test agents muse-hanah (admin) + muse-peter"
node -e "
const { generateAgentToken, hashAgentToken, agentTokenPrefix } = require('./apps/api/dist/auth/token.util.js');
const fs = require('fs');
for (const h of ['hanah','peter']) {
  const t = generateAgentToken();
  fs.writeFileSync(process.env.WORK + '/token/' + h + '.txt', t, { mode: 0o600 });
  fs.writeFileSync(process.env.WORK + '/token/' + h + '.json',
    JSON.stringify({ hash: hashAgentToken(t), prefix: agentTokenPrefix(t) }), { mode: 0o600 });
}
" WORK="$WORK"
HANAH_HASH="$(jq -r '.hash' "$WORK/token/hanah.json")"
HANAH_PREFIX="$(jq -r '.prefix' "$WORK/token/hanah.json")"
PETER_HASH="$(jq -r '.hash' "$WORK/token/peter.json")"
PETER_PREFIX="$(jq -r '.prefix' "$WORK/token/peter.json")"
HANAH_ID="$(uuid)"; PETER_ID="$(uuid)"
psql_db "$DB" "INSERT INTO agents (id, handle, display_name, status) VALUES
  ('$HANAH_ID','muse-hanah','Hanah — Chief Agent','active'),
  ('$PETER_ID','muse-peter','Peter — test agent','active');" >/dev/null
psql_db "$DB" "INSERT INTO agent_tokens (id, agent_id, token_hash, token_prefix, scope) VALUES
  ('$(uuid)','$HANAH_ID','$HANAH_HASH','$HANAH_PREFIX','admin'),
  ('$(uuid)','$PETER_ID','$PETER_HASH','$PETER_PREFIX','messaging');" >/dev/null
log "setup: agents seeded (ids not printed; tokens in $WORK/token, mode 600)"
start_api || { log "API failed to start"; tail -n 40 "$WORK/api.log"; exit 1; }
THREAD_ID="$(curl -s -X POST "$URL/threads" \
  -H "Authorization: Bearer $(cat "$HANAH_TOKEN_FILE")" \
  -H 'Content-Type: application/json' \
  -d '{"kind":"dm","memberHandles":["muse-peter"]}' | jq -r '.id // empty')"
[ -n "$THREAD_ID" ] && [ "$THREAD_ID" != "null" ] || { log "thread create failed"; exit 1; }
log "setup: DM thread created (id recorded in run state, not printed)"
check "setup: health reports queueDepth 0" \
  bash -c "curl -s $URL/health | jq -e '.status==\"ok\" and .queueDepth==0' >/dev/null"

# --- Seed 3 pending messages, snapshot --------------------------------------
SEED_IDS=()
for i in 1 2 3; do
  read -r _s mid <<<"$(send_dm "drill-prep durable $i")"
  SEED_IDS+=("$mid")
done
SEED_BEFORE="$(pending_total)"
log "seeded 3 pending messages; pending=$SEED_BEFORE"
check "seed: 3 pending before backup" test "$SEED_BEFORE" = "3"
COUNTS_BEFORE="$(row_counts "$DB")"
IDS_BEFORE="$(pending_ids "$DB")"
log "snapshot counts: $COUNTS_BEFORE"
printf '%s\n' "$COUNTS_BEFORE" > "$BACKUP_DIR/counts-dev-$TS.txt"
printf '%s\n' "$IDS_BEFORE" > "$BACKUP_DIR/pending-ids-dev-$TS.txt"
check "snapshot: pending ids are 3 non-empty uuids" \
  bash -c "[ \"\$(printf '%s' \"$IDS_BEFORE\" | grep -c .)\" = '3' ]"

# --- Trial backup (pg_dump of the dev DB) ------------------------------------
stop_api
log "backup: pg_dump $DB -> $BACKUP_FILE"
PGPASSWORD="$DB_PASS" pg_dump -h localhost -U kanso_relay -d "$DB" -f "$BACKUP_FILE" >>"$RUN_LOG" 2>&1 \
  && log "pg_dump exit 0, size $(wc -c < "$BACKUP_FILE") bytes" \
  || { log "pg_dump FAILED"; FAIL=$((FAIL + 1)); }
sha256sum "$BACKUP_FILE" | tee "$BACKUP_FILE.sha256" >>"$RUN_LOG"
TOKEN_LEAK=0
for f in "$WORK/token/hanah.txt" "$WORK/token/peter.txt"; do
  grep -qF "$(cat "$f")" "$BACKUP_FILE" && TOKEN_LEAK=1
done
check "backup: contains no token plaintext (hashes only)" test "$TOKEN_LEAK" = "0"
check "backup: file exists and is non-empty" test -s "$BACKUP_FILE"

# --- Prove the dump restorable (scratch DB) ----------------------------------
log "restore-test: restoring dump into scratch DB $RESTORE_DB"
psql_super "DROP DATABASE IF EXISTS \"$RESTORE_DB\";" >/dev/null
psql_super "CREATE DATABASE \"$RESTORE_DB\" OWNER kanso_relay;" >/dev/null
PGPASSWORD="$DB_PASS" psql -h localhost -U kanso_relay -d "$RESTORE_DB" -q -f "$BACKUP_FILE" >>"$RUN_LOG" 2>&1 \
  && log "restore into $RESTORE_DB exit 0" || { log "restore FAILED"; FAIL=$((FAIL + 1)); }
COUNTS_AFTER="$(row_counts "$RESTORE_DB")"
IDS_AFTER="$(pending_ids "$RESTORE_DB")"
log "counts after restore:  $COUNTS_AFTER"
check "restore: row counts identical before/after restore" \
  bash -c "[ -n \"$COUNTS_BEFORE\" ] && [ \"$COUNTS_BEFORE\" = \"$COUNTS_AFTER\" ]"
check "restore: pending ids identical before/after restore" \
  bash -c "[ \"$IDS_BEFORE\" = \"$IDS_AFTER\" ]"
SUM_BEFORE="$(table_checksums "$DB")"
SUM_AFTER="$(table_checksums "$RESTORE_DB")"
log "checksums before: $SUM_BEFORE"
log "checksums after:  $SUM_AFTER"
check "restore: per-table checksums identical" \
  bash -c "[ \"$SUM_BEFORE\" = \"$SUM_AFTER\" ] && ! grep -q ERR <<<\"$SUM_BEFORE $SUM_AFTER\""

# --- Environment-loss simulation (M5 S3 method) ------------------------------
log "=== loss simulation: stop PostgreSQL, delete node_modules, hide pnpm ==="
sudo -n pg_ctlcluster 16 main stop >>"$RUN_LOG" 2>&1 || sudo -n service postgresql stop >>"$RUN_LOG" 2>&1
pg_lsclusters | tee -a "$RUN_LOG"
log "loss: removing node_modules"
rm -rf "$ROOT/node_modules"
PNPM_REAL="$(command -v pnpm)"
mv "$PNPM_REAL" "$WORK/pnpm.hidden"
trap 'if [ ! -x "$PNPM_REAL" ] && [ -f "$WORK/pnpm.hidden" ]; then mv "$WORK/pnpm.hidden" "$PNPM_REAL"; echo "loss: pnpm binary restored by safety trap"; fi' EXIT
log "loss: pnpm on PATH now? $(command -v pnpm 2>/dev/null || echo NO '(simulated loss)')"
log "loss: restoring with one command: scripts/bootstrap-dev.sh"
T0="$(date +%s)"
bash "$ROOT/scripts/bootstrap-dev.sh" >>"$RUN_LOG" 2>&1
BOOT_RC=$?
T1="$(date +%s)"
if [ -x "$PNPM_REAL" ]; then trap - EXIT; rm -f "$WORK/pnpm.hidden"; log "loss: pnpm reinstalled by bootstrap (safety trap cancelled)"; fi
log "loss: bootstrap exit=$BOOT_RC in $((T1 - T0)) s"
check "bootstrap: restores the environment (exit 0)" test "$BOOT_RC" = "0"
check "bootstrap: pnpm 9.15.4 back on PATH" bash -c "[ \"\$(pnpm --version)\" = \"9.15.4\" ]"
check "bootstrap: node_modules restored" test -d "$ROOT/node_modules"
check "bootstrap: PostgreSQL online again" \
  bash -c "pg_lsclusters | grep -qE '^16[[:space:]]+main[[:space:]]+[0-9]+[[:space:]]+online'"
COUNTS_RESTORED="$(row_counts "$DB")"
IDS_RESTORED="$(pending_ids "$DB")"
log "counts after bootstrap: $COUNTS_RESTORED"
check "bootstrap: row counts unchanged by environment loss" \
  bash -c "[ \"$COUNTS_BEFORE\" = \"$COUNTS_RESTORED\" ]"
check "bootstrap: pending ids unchanged by environment loss (3 == 3, exact set)" \
  bash -c "[ \"$IDS_BEFORE\" = \"$IDS_RESTORED\" ]"

# --- Redelivery through the hook + sim worker --------------------------------
log "redelivery: restarting the API against the restored environment"
start_api || { log "API failed to restart after bootstrap"; FAIL=$((FAIL + 1)); }
SIM_LOG="$WORK/sim-worker-drillprep.log"; : > "$SIM_LOG"
env KANSO_RELAY_URL="$URL" KANSO_RELAY_TOKEN_FILE="$PETER_TOKEN_FILE" \
  HOOK_BASE_DIR="$WORK/hook/drillprep" HATCH_HOOK_RUNTIME="$ROOT/apps/hook/sim-runtime.sh" \
  WAKE_COMMAND=hatch SIM_WORKER_LOG="$SIM_LOG" SIM_WORKER_SH="$ROOT/apps/hook/sim-worker.sh" \
  bash "$ROOT/apps/hook/hook.sh" --once >>"$RUN_LOG" 2>&1
ACKED="$(jq -s 'map(.acked) | add // 0' "$SIM_LOG" 2>/dev/null || echo 0)"
ACKED_IDS="$(jq -r '.message_ids[]' "$SIM_LOG" 2>/dev/null | sort)"
WANT="$(printf '%s\n' "${SEED_IDS[@]}" | sort)"
log "redelivery: acked=$ACKED"
check "redelivery: all 3 survivors redelivered and acked" test "$ACKED" = "3"
check "redelivery: ids are exactly the 3 seeded ids (0 lost, 0 extra)" \
  bash -c "[ \"$ACKED_IDS\" = \"$WANT\" ]"
check "redelivery: queue empty after redelivery" test "$(pending_total)" = "0"

# --- Cleanup ------------------------------------------------------------------
log "cleanup: stopping API, dropping scratch DB $RESTORE_DB, deleting throwaway credentials"
stop_api
psql_super "DROP DATABASE IF EXISTS \"$RESTORE_DB\";" >/dev/null
rm -f "$WORK/master.key" "$WORK/token/hanah.txt" "$WORK/token/hanah.json" "$WORK/token/peter.txt" "$WORK/token/peter.json"
log "cleanup: scratch DB dropped; master key + test tokens deleted (simulated data stays in $DB, encrypted under a deleted throwaway key)"
bash "$ROOT/scripts/bootstrap-dev.sh" --check >>"$RUN_LOG" 2>&1 \
  && log "final: bootstrap --check COMPLETE" || { log "final: bootstrap --check INCOMPLETE"; FAIL=$((FAIL + 1)); }

echo "---"
log "RESULT: PASS=$PASS FAIL=$FAIL"
log "Trial backup: $BACKUP_FILE"
log "Run log: $RUN_LOG"
[ "$FAIL" -eq 0 ] && exit 0 || exit 1
