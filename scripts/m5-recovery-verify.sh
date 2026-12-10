#!/usr/bin/env bash
# KANSO Relay — M5 failure-recovery verification driver (Worker C).
#
# Runs the live kill/restart/backup scenarios of
# docs/recovery/recovery-verification.md against a scratch PostgreSQL
# database and a real API build on port 3101. All data is simulated
# (test agents muse-hanah / muse-peter, "m5-recov ..." texts). No real
# agent messages, no tokens printed to stdout: tokens live only in
# $WORK/token/ (mode 600) and are passed to curl via files.
#
# Usage:
#   bash scripts/m5-recovery-verify.sh [--skip-long-wait]
#     --skip-long-wait  skip the real 300 s lease-expiry wall-clock
#                       wait in S5 (uses the M3 backdate simulation
#                       instead and marks S5 as PARTIAL).
#
# Layout:
#   $WORK (~/.cache/kanso-relay-m5)  transient state: tokens, hook
#     state, API log, pg_dump, proxy script. NOT in the repo.
#   docs/recovery/runs/2026-12-08-m5-recovery.log
#     full transcript of this run (committed as evidence).
#
# Exit 0 = every scenario passed; 1 = at least one FAIL/PARTIAL.
# Individual scenario results are also printed as PASS/FAIL lines so
# the transcript is the evidence — a scenario is PASS only when the
# live run observed the claimed behaviour.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SKIP_LONG_WAIT=0
[[ "${1:-}" == "--skip-long-wait" ]] && SKIP_LONG_WAIT=1

DB="kanso_relay_recov5"
RESTORE_DB="kanso_relay_recov5_restore"
PORT=3101
URL="http://localhost:$PORT"
WORK="$HOME/.cache/kanso-relay-m5"
RUN_DIR="$ROOT/docs/recovery/runs"
RUN_LOG="$RUN_DIR/2026-12-08-m5-recovery.log"
mkdir -p "$WORK/token" "$WORK/hook" "$RUN_DIR"
chmod 700 "$WORK" "$WORK/token"

DB_PASS="$(grep -E '^DATABASE_PASSWORD=' "$ROOT/.env.example" | head -n 1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
[ -n "$DB_PASS" ] || { echo "driver: cannot read DATABASE_PASSWORD from .env.example" >&2; exit 2; }
MASTER_KEY="$(openssl rand -hex 32)"

PASS=0; FAIL=0; PARTIAL=0
log() { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*" | tee -a "$RUN_LOG"; }
check() { # check <name> <shell-condition...>
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then
    log "PASS: $name"; PASS=$((PASS + 1))
  else
    log "FAIL: $name"; FAIL=$((FAIL + 1))
  fi
}
partial() { log "PARTIAL: $1"; PARTIAL=$((PARTIAL + 1)); }
now_ms() { date +%s%3N; }
uuid() { cat /proc/sys/kernel/random/uuid; }

psql_super() { sudo -n -u postgres psql -v ON_ERROR_STOP=1 -tAc "$1"; }
psql_db() { # psql_db <db> <sql>
  # -w: never prompt for a password (a prompt would block forever on a
  # non-interactive stdin); fail fast instead.
  PGPASSWORD="$DB_PASS" psql -w -h localhost -U kanso_relay -d "$1" -v ON_ERROR_STOP=1 -tAc "$2"
}
db_count() { psql_db "$1" "SELECT count(*) FROM $2;"; }
queue_status_count() { # $1=db $2=status
  psql_db "$1" "SELECT count(*) FROM queue_entries WHERE status='$2';"
}
api_pid_file="$WORK/api.pid"

wait_health() { # wait up to 30 s for /health
  for _ in $(seq 1 60); do
    curl -sf "$URL/health" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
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
  # NOTE: `exec` makes the background job's process become node itself,
  # so $! is the real API pid (without exec it would be the subshell's
  # pid and stop_api/kill9_api would leave node running orphaned).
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
  # No pkill: a sibling dev API (e.g. port 3000) may share the same
  # command line and must never be touched by this script.
}
kill9_api() {
  local pid; pid="$(cat "$api_pid_file" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -9 "$pid" 2>/dev/null || true
  rm -f "$api_pid_file"
  sleep 1
  curl -sf "$URL/health" >/dev/null 2>&1 && { log "api still responding after kill -9"; return 1; }
  log "API dead after kill -9 (port $PORT closed)"
  return 0
}

# --- REST helpers (tokens read from files, never echoed) ------------------
# Exported so `bash -c` inside check() can use them too. DB_PASS is the
# dev-only password from .env.example (test databases only).
export DB RESTORE_DB PORT URL WORK DB_PASS
export -f psql_super psql_db db_count queue_status_count
HANAH_TOKEN_FILE="$WORK/token/hanah.txt"
PETER_TOKEN_FILE="$WORK/token/peter.txt"
send_dm() { # send_dm <text> -> prints "<sent_ms> <message_id>"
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

# --- Setup -----------------------------------------------------------------
: > "$RUN_LOG"
log "M5 recovery verification run — $(date -Iseconds) — db $DB, port $PORT"
log "setup: building the API (dist must be current before any step uses it)"
pnpm --filter @kanso-relay/api build >>"$RUN_LOG" 2>&1 \
  || { log "api build FAILED"; exit 1; }
for f in "$ROOT/apps/api/dist/main.js" "$ROOT/apps/api/dist/auth/token.util.js"; do
  [ -f "$f" ] || { log "setup: missing build output $f"; exit 1; }
done
log "setup: build outputs present (dist/main.js, dist/auth/token.util.js)"
log "setup: dropping/creating scratch database $DB"
psql_super "DROP DATABASE IF EXISTS \"$DB\";" >/dev/null
psql_super "DROP DATABASE IF EXISTS \"$RESTORE_DB\";" >/dev/null
psql_super "CREATE DATABASE \"$DB\" OWNER kanso_relay;" >/dev/null
log "setup: running migrations (Init + Allowlist + RenewalCount)"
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

# --- S1: native wake (mandatory criterion 1) -------------------------------
log "=== S1: native wake (hatch) ==="
log "S1-investigation: HATCH_HOOK_RUNTIME is ${HATCH_HOOK_RUNTIME:-<unset>} in this shell"
log "S1-investigation: hatch binary: $(file /opt/hatch/bin/hatch | cut -d: -f2-)"
HATCH_HELP="$(timeout 10 /opt/hatch/bin/hatch --help </dev/null 2>&1 | head -n 5)"
log "S1-investigation: hatch --help says: $(printf '%s' "$HATCH_HELP" | tr '\n' ' | ')"
check "S1a: hook refuses WAKE_COMMAND=hatch with no runtime wake function (exit 2)" \
  bash -c "env -u HATCH_HOOK_RUNTIME WAKE_COMMAND=hatch KANSO_RELAY_URL=$URL KANSO_RELAY_TOKEN_FILE=$PETER_TOKEN_FILE HOOK_BASE_DIR=$WORK/hook/s1 bash $ROOT/apps/hook/hook.sh --once 2>&1 | grep -q 'no runtime .wake. function'"
# Real-runtime wake: no callable wake exists on this machine.
log "S1a-VERDICT: FAIL — no real Hatch runtime wake is callable from hook.sh on this machine (daemon binary only, no wake subcommand, HATCH_HOOK_RUNTIME unset, no runtime file on disk). See recovery-verification.md §4."
FAIL=$((FAIL + 1))

# Simulated runtime: proves the hook side of the hatch path, not the runtime.
log "S1b: simulated-runtime wake end-to-end (hook hatch path + sim worker via MCP inbox + ack)"
SIM_LOG="$WORK/sim-worker-s1.log"; : > "$SIM_LOG"
read -r T_SEND MSG1 <<<"$(send_dm "m5-recov s1 probe")"
[ -n "$MSG1" ] || { log "S1b: send failed"; FAIL=$((FAIL + 1)); }
env KANSO_RELAY_URL="$URL" KANSO_RELAY_TOKEN_FILE="$PETER_TOKEN_FILE" \
  HOOK_BASE_DIR="$WORK/hook/s1" HATCH_HOOK_RUNTIME="$ROOT/apps/hook/sim-runtime.sh" \
  WAKE_COMMAND=hatch SIM_WORKER_LOG="$SIM_LOG" SIM_WORKER_SH="$ROOT/apps/hook/sim-worker.sh" \
  bash "$ROOT/apps/hook/hook.sh" --once >>"$RUN_LOG" 2>&1
WAKE="$(tail -n 1 "$SIM_LOG" 2>/dev/null || true)"
T_ACK="$(printf '%s' "$WAKE" | jq -r '.ack_ms // empty')"
T_WAKE="$(printf '%s' "$WAKE" | jq -r '.wake_start_ms // empty')"
S1B_ACKED="$(printf '%s' "$WAKE" | jq -r '.acked // 0')"
log "S1b: sent_ms=$T_SEND wake_start_ms=$T_WAKE ack_ms=$T_ACK (full chain in $SIM_LOG)"
check "S1b: simulated wake acked the message (1 acked)" test "$S1B_ACKED" = "1"
check "S1b: queue empty after simulated wake" test "$(pending_total)" = "0"
if [ -n "$T_ACK" ] && [ -n "$T_SEND" ]; then
  log "S1b: send→ack latency = $((T_ACK - T_SEND)) ms (simulated worker, uncongested)"
fi

# --- S2: p95 latency in a recovery context ----------------------------------
log "=== S2: p95 latency (recovery context) ==="
measure_p95() { # $1 = label, $2 = count; sends $2 messages, drains via hook loop, reports p50/p95 send->ack
  local label="$1" n="$2" i send_ms mid
  local sends_file="$WORK/sends-$label.jsonl"; : > "$sends_file"
  local simlog="$WORK/sim-worker-$label.log"; : > "$simlog"
  for i in $(seq 1 "$n"); do
    read -r send_ms mid <<<"$(send_dm "m5-recov $label msg $i")"
    printf '{"msg":"%s","sent_ms":%s}\n' "$mid" "$send_ms" >> "$sends_file"
  done
  log "S2: $label — sent $n messages, draining with hook --loop + sim worker (200 ms work)"
  setsid env KANSO_RELAY_URL="$URL" KANSO_RELAY_TOKEN_FILE="$PETER_TOKEN_FILE" \
    HOOK_BASE_DIR="$WORK/hook/$label" HATCH_HOOK_RUNTIME="$ROOT/apps/hook/sim-runtime.sh" \
    WAKE_COMMAND=hatch SIM_WORKER_LOG="$simlog" SIM_WORKER_SH="$ROOT/apps/hook/sim-worker.sh" \
    SIM_WORKER_DELAY_MS=200 HOOK_POLL_INTERVAL_SECONDS=2 \
    timeout 120 bash "$ROOT/apps/hook/hook.sh" --loop >>"$RUN_LOG" 2>&1 &
  local hook_pgid=$!
  for _ in $(seq 1 120); do
    [ "$(pending_total)" = "0" ] && [ "$(wc -l < "$simlog" 2>/dev/null || echo 0)" -ge 1 ] && break
    sleep 1
  done
  # All acks observed? every sent id must appear in an acked batch.
  sleep 2; kill -TERM -- "-$hook_pgid" 2>/dev/null || true; sleep 1
  kill -KILL -- "-$hook_pgid" 2>/dev/null || true; wait "$hook_pgid" 2>/dev/null || true
  python3 - "$sends_file" "$simlog" "$label" <<'PYEOF' | tee -a "$RUN_LOG"
import json, sys
sends_file, simlog, label = sys.argv[1], sys.argv[2], sys.argv[3]
sent = {}
for line in open(sends_file):
    d = json.loads(line); sent[d["msg"]] = d["sent_ms"]
batches = [json.loads(l) for l in open(simlog) if l.strip()]
lat = []
acked_ids = set()
for b in batches:
    for mid in b.get("message_ids", []):
        acked_ids.add(mid)
        if mid in sent:
            lat.append(b["ack_ms"] - sent[mid])
lat.sort()
missing = [m for m in sent if m not in acked_ids]
print(f"S2 {label}: batches={len(batches)} acked_ids={len(acked_ids)} sent={len(sent)} missing={len(missing)}")
if lat:
    p50 = lat[len(lat)//2]
    p95 = lat[max(0, int(len(lat)*0.95)-1)]
    print(f"S2 {label}: per-message send->ack ms sorted: {lat}")
    print(f"S2 {label}: n={len(lat)} p50={p50} ms p95={p95} ms max={lat[-1]} ms")
else:
    print(f"S2 {label}: NO PER-MESSAGE LATENCIES")
PYEOF
}
export WORK
measure_p95 "burst10" 10
check "S2: burst10 fully acked (processed_events == 10)" \
  bash -c "[ \"\$(db_count $DB processed_events)\" -ge 10 ]"

# --- S3: VM-replacement simulation (mandatory criterion 3) -----------------
log "=== S3: VM-replacement simulation (bootstrap restore) ==="
S3_IDS=()
for i in 1 2 3; do
  read -r _s mid <<<"$(send_dm "m5-recov s3 durable $i")"
  S3_IDS+=("$mid")
done
S3_BEFORE="$(pending_total)"
log "S3: seeded 3 pending messages; pending=$S3_BEFORE"
check "S3: 3 pending before environment loss" test "$S3_BEFORE" = "3"
log "S3: stopping the API, then PostgreSQL (simulated host loss)"
stop_api
sudo -n pg_ctlcluster 16 main stop >>"$RUN_LOG" 2>&1 || sudo -n service postgresql stop >>"$RUN_LOG" 2>&1
pg_lsclusters | tee -a "$RUN_LOG"
log "S3: removing node_modules (simulated environment loss)"
rm -rf "$ROOT/node_modules"
# Simulate pnpm loss by moving the real pnpm binary aside (NOT by
# hiding it behind a shim PATH: a shim PATH also hides /usr/bin, so a
# reinstall by bootstrap could never become visible to the script —
# that was a harness bug in runs 2–4, not a product bug). Bootstrap
# must reinstall it via npm -g on the normal PATH. A trap restores
# the binary if the script exits before bootstrap reinstalls it.
PNPM_REAL="$(command -v pnpm)"
mv "$PNPM_REAL" "$WORK/pnpm.hidden"
trap 'if [ ! -x "$PNPM_REAL" ] && [ -f "$WORK/pnpm.hidden" ]; then mv "$WORK/pnpm.hidden" "$PNPM_REAL"; echo "S3: pnpm binary restored by safety trap"; fi' EXIT
log "S3: pnpm on PATH now? $(command -v pnpm 2>/dev/null || echo NO '(simulated loss)')"
log "S3: restoring with one command: scripts/bootstrap-dev.sh"
bash "$ROOT/scripts/bootstrap-dev.sh" >>"$RUN_LOG" 2>&1
BOOT_RC=$?
if [ -x "$PNPM_REAL" ]; then trap - EXIT; rm -f "$WORK/pnpm.hidden"; log "S3: pnpm reinstalled by bootstrap (safety trap cancelled)"; fi
log "S3: bootstrap exit=$BOOT_RC"
check "S3: bootstrap restores the environment (exit 0)" test "$BOOT_RC" = "0"
check "S3: pnpm 9.15.4 back on PATH" bash -c "[ \"\$(pnpm --version)\" = \"9.15.4\" ]"
check "S3: node_modules restored" test -d "$ROOT/node_modules"
check "S3: PostgreSQL online again" \
  bash -c "pg_lsclusters | grep -qE '^16[[:space:]]+main[[:space:]]+[0-9]+[[:space:]]+online'"
log "S3: restarting the API against the restored environment"
start_api || { log "S3: API failed to restart after bootstrap"; FAIL=$((FAIL + 1)); }
S3_AFTER="$(pending_total)"
log "S3: pending after restore = $S3_AFTER (before: $S3_BEFORE)"
check "S3: queue intact after environment loss (pending 3 == 3)" test "$S3_AFTER" = "3"
# Redeliver the 3 survivors through the hook + sim worker.
SIM_LOG="$WORK/sim-worker-s3.log"; : > "$SIM_LOG"
env KANSO_RELAY_URL="$URL" KANSO_RELAY_TOKEN_FILE="$PETER_TOKEN_FILE" \
  HOOK_BASE_DIR="$WORK/hook/s3" HATCH_HOOK_RUNTIME="$ROOT/apps/hook/sim-runtime.sh" \
  WAKE_COMMAND=hatch SIM_WORKER_LOG="$SIM_LOG" SIM_WORKER_SH="$ROOT/apps/hook/sim-worker.sh" \
  bash "$ROOT/apps/hook/hook.sh" --once >>"$RUN_LOG" 2>&1
S3_ACKED="$(jq -s 'map(.acked) | add // 0' "$SIM_LOG" 2>/dev/null || echo 0)"
S3_ACKED_IDS="$(jq -r '.message_ids[]' "$SIM_LOG" 2>/dev/null | sort)"
S3_WANT="$(printf '%s\n' "${S3_IDS[@]}" | sort)"
log "S3: redelivered+acked=$S3_ACKED"
check "S3: all 3 survivors redelivered and acked" test "$S3_ACKED" = "3"
check "S3: redelivered ids are exactly the 3 seeded ids (0 lost, 0 extra)" \
  bash -c "[ \"$S3_ACKED_IDS\" = \"$S3_WANT\" ]"
check "S3: queue empty after redelivery" test "$(pending_total)" = "0"
log "S3-NOTE: what this does NOT verify — a REAL new VM (different host/disk/IP/TLS/secret store, data restored from backup only). That still needs a fresh-host run; see recovery-verification.md §5."

# --- S4: backup / restore ----------------------------------------------------
log "=== S4: backup and restore ==="
for i in 1 2 3 4; do send_dm "m5-recov s4 backup $i" >/dev/null; done
# One claimed-but-unacked batch too, so the restore is checked with mixed state.
CLAIM_RESP="$(curl -s -X POST "$URL/queue/claim" -H "Authorization: Bearer $(cat "$PETER_TOKEN_FILE")" -H 'Content-Type: application/json' -d '{}')"
S4_BATCH="$(printf '%s' "$CLAIM_RESP" | jq -r '.batchId // empty')"
S4_CLAIMED_N="$(printf '%s' "$CLAIM_RESP" | jq -r '.count // 0')"
if [ -z "$S4_BATCH" ]; then
  log "S4: claim returned no batch (claim response: $(printf '%s' "$CLAIM_RESP" | head -c 200)) — mixed-state restore cannot be checked"
  FAIL=$((FAIL + 1)); log "FAIL: S4: claim returned a batch to leave unacked for the dump"
fi
log "S4: claimed batch $S4_BATCH count=$S4_CLAIMED_N (left unacked for the dump)"
S4_COUNTS_BEFORE="$(for t in agents agent_tokens threads thread_members messages queue_entries processed_events audit_logs; do printf '%s=%s ' "$t" "$(db_count "$DB" "$t")"; done)"
log "S4: row counts before backup: $S4_COUNTS_BEFORE"
log "S4: pg_dump $DB -> $WORK/backup-recov5.sql"
PGPASSWORD="$DB_PASS" pg_dump -h localhost -U kanso_relay -d "$DB" -f "$WORK/backup-recov5.sql" >>"$RUN_LOG" 2>&1 \
  && log "S4: pg_dump exit 0, size $(wc -c < "$WORK/backup-recov5.sql") bytes" \
  || { log "S4: pg_dump FAILED"; FAIL=$((FAIL + 1)); }
# The dump must not contain any test token plaintext (only hashes).
TOKEN_LEAK=0
for f in "$WORK/token/hanah.txt" "$WORK/token/peter.txt"; do
  grep -qF "$(cat "$f")" "$WORK/backup-recov5.sql" && TOKEN_LEAK=1
done
check "S4: backup contains no token plaintext (hashes only)" test "$TOKEN_LEAK" = "0"
psql_super "DROP DATABASE IF EXISTS \"$RESTORE_DB\";" >/dev/null
psql_super "CREATE DATABASE \"$RESTORE_DB\" OWNER kanso_relay;" >/dev/null
PGPASSWORD="$DB_PASS" psql -h localhost -U kanso_relay -d "$RESTORE_DB" -q -f "$WORK/backup-recov5.sql" >>"$RUN_LOG" 2>&1 \
  && log "S4: restore into $RESTORE_DB exit 0" || { log "S4: restore FAILED"; FAIL=$((FAIL + 1)); }
S4_COUNTS_AFTER="$(for t in agents agent_tokens threads thread_members messages queue_entries processed_events audit_logs; do printf '%s=%s ' "$t" "$(db_count "$RESTORE_DB" "$t")"; done)"
log "S4: row counts after restore:  $S4_COUNTS_AFTER"
# Non-vacuous comparison: counts must be present (digits) on both sides.
check "S4: row counts readable on both databases (no empty counts)" \
  bash -c "grep -qE 'agents=[0-9]+' <<<\"$S4_COUNTS_BEFORE\" && grep -qE 'agents=[0-9]+' <<<\"$S4_COUNTS_AFTER\""
check "S4: row counts identical before/after restore" \
  bash -c "[ -n \"$S4_COUNTS_BEFORE\" ] && [ \"$S4_COUNTS_BEFORE\" = \"$S4_COUNTS_AFTER\" ]"
# Checksum comparison per table (id-ordered content hash; messages hold ciphertext).
S4_SUM_BEFORE="$(for t in agents threads messages queue_entries processed_events; do printf '%s:' "$t"; psql_db "$DB" "SELECT coalesce(md5(string_agg(x::text, ',' ORDER BY x)), 'empty') FROM (SELECT * FROM $t) s(x);" 2>/dev/null || echo ERR; done | tr '\n' ' ')"
S4_SUM_AFTER="$(for t in agents threads messages queue_entries processed_events; do printf '%s:' "$t"; psql_db "$RESTORE_DB" "SELECT coalesce(md5(string_agg(x::text, ',' ORDER BY x)), 'empty') FROM (SELECT * FROM $t) s(x);" 2>/dev/null || echo ERR; done | tr '\n' ' ')"
log "S4: checksums before: $S4_SUM_BEFORE"
log "S4: checksums after:  $S4_SUM_AFTER"
# Non-vacuous: no ERR markers and non-empty on both sides.
check "S4: per-table checksums identical after restore" \
  bash -c "case \"$S4_SUM_BEFORE\" in *ERR*|'') false;; *) [ -n \"$S4_SUM_BEFORE\" ] && [ \"$S4_SUM_BEFORE\" = \"$S4_SUM_AFTER\" ];; esac"
check "S4: claimed batch survives restore (status=claimed count preserved)" \
  bash -c "[ -n \"$S4_BATCH\" ] && [ \"\$(queue_status_count $RESTORE_DB claimed)\" = \"$S4_CLAIMED_N\" ]"
# Retention: the 7-day rule is a documented policy + TTL constants; check
# whether any implemented mechanism rotates BACKUPS (not messages).
log "S4-retention: MESSAGE_TTL_UNACKED_DAYS / ACKED_HOURS in code:"
grep -n "MESSAGE_TTL\|RETENTION" "$ROOT/packages/shared/src/constants.ts" | tee -a "$RUN_LOG"
if grep -rn "backup" "$ROOT/scripts/" "$ROOT/apps/api/src/retention/" --include="*.sh" --include="*.ts" -il | grep -v m5-recovery | grep -q .; then
  log "S4-retention: a backup-rotation implementation exists (see grep above)"
else
  partial "S4-retention: NO implemented backup rotation — the 7-day backup retention is a documented policy only (docs/recovery/backup-restore.md §2); message TTL purge (7 d unacked / 24 h acked) IS code-enforced by RetentionService"
fi
# Cleanup: ack the S4 claimed batch on the live DB so later scenarios start clean.
if [ -n "$S4_BATCH" ]; then
S4_ENTRY_IDS="$(printf '%s' "$CLAIM_RESP" | jq -c '[.entries[]?.id]')"
curl -s -X POST "$URL/queue/ack" -H "Authorization: Bearer $(cat "$PETER_TOKEN_FILE")" \
  -H 'Content-Type: application/json' -d "{\"batchId\":\"$S4_BATCH\",\"entryIds\":$S4_ENTRY_IDS}" >>"$RUN_LOG" 2>&1
fi
check "S4-cleanup: claimed batch acked, queue empty" test "$(pending_total)" = "0"

# --- S6: PostgreSQL restart mid-processing ----------------------------------
log "=== S6: PostgreSQL restart mid-processing ==="
send_dm "m5-recov s6 pending-a" >/dev/null
send_dm "m5-recov s6 pending-b" >/dev/null
send_dm "m5-recov s6 to-claim" >/dev/null
CLAIM6="$(curl -s -X POST "$URL/queue/claim" -H "Authorization: Bearer $(cat "$PETER_TOKEN_FILE")" -H 'Content-Type: application/json' -d '{}')"
BATCH6="$(printf '%s' "$CLAIM6" | jq -r '.batchId // empty')"
log "S6: claimed batch $BATCH6 (all 3); now restarting PostgreSQL with 3 claimed, 0 pending"
if [ -z "$BATCH6" ]; then
  log "S6: claim returned no batch (response: $(printf '%s' "$CLAIM6" | head -c 200)) — claimed-half cannot run; continuing with pending-only restart check"
  FAIL=$((FAIL + 1)); log "FAIL: S6: claim returned a batch (3 claimed)"
fi
[ -n "$BATCH6" ] && check "S6: 3 claimed before restart" test "$(queue_status_count "$DB" claimed)" = "3"
stop_api
sudo -n pg_ctlcluster 16 main restart >>"$RUN_LOG" 2>&1
pg_lsclusters | tee -a "$RUN_LOG"
start_api || { log "S6: API failed to restart after PostgreSQL restart"; FAIL=$((FAIL + 1)); }
log "S6: after restart — pending=$(queue_status_count "$DB" pending) claimed=$(queue_status_count "$DB" claimed)"
if [ -n "$BATCH6" ]; then
check "S6: claimed batch intact after PostgreSQL restart (3 claimed)" \
  test "$(queue_status_count "$DB" claimed)" = "3"
BATCH6_AFTER="$(psql_db "$DB" "SELECT batch_id FROM queue_entries WHERE status='claimed' LIMIT 1;")"
check "S6: same batch id survives the restart" test "$BATCH6_AFTER" = "$BATCH6"
# Ack the claimed batch; then verify exactly-once effects.
EIDS6="$(printf '%s' "$CLAIM6" | jq -c '[.entries[]?.id]')"
curl -s -X POST "$URL/queue/ack" -H "Authorization: Bearer $(cat "$PETER_TOKEN_FILE")" \
  -H 'Content-Type: application/json' -d "{\"batchId\":\"$BATCH6\",\"entryIds\":$EIDS6}" >>"$RUN_LOG" 2>&1
check "S6: batch acked after restart, queue empty" test "$(pending_total)" = "0"
else
check "S6: pending intact after restart (3 pending, no claim was made)" \
  test "$(queue_status_count "$DB" pending)" = "3"
fi
PROC6="$(db_count "$DB" processed_events)"
log "S6: processed_events total now $PROC6 (3 new from this scenario expected on top of earlier runs)"

# --- S7a: kill hook mid-poll -------------------------------------------------
log "=== S7a: kill hook mid-poll ==="
wait_health || { log "S7a: API unreachable before test — scenario cannot run"; FAIL=$((FAIL + 1)); }
SIM_LOG="$WORK/sim-worker-s7a.log"; : > "$SIM_LOG"
send_dm "m5-recov s7a kill-mid-wake" >/dev/null
env KANSO_RELAY_URL="$URL" KANSO_RELAY_TOKEN_FILE="$PETER_TOKEN_FILE" \
  HOOK_BASE_DIR="$WORK/hook/s7a" HATCH_HOOK_RUNTIME="$ROOT/apps/hook/sim-runtime.sh" \
  WAKE_COMMAND=hatch SIM_WORKER_LOG="$SIM_LOG" SIM_WORKER_SH="$ROOT/apps/hook/sim-worker.sh" \
  SIM_WORKER_DELAY_MS=8000 HOOK_POLL_INTERVAL_SECONDS=2 \
  bash "$ROOT/apps/hook/hook.sh" --loop >>"$RUN_LOG" 2>&1 &
HOOK_LOOP_PID=$!
# Wait until the wake has started (sim-worker log shows the batch only at
# the END; instead watch worker.info for the batch id, i.e. wake in flight).
# Up to 30 s: the first poll cycle can be slow right after a restart.
for _ in $(seq 1 300); do
  [ -f "$WORK/hook/s7a/state/worker.info" ] \
    && [ "$(awk '{print $3}' "$WORK/hook/s7a/state/worker.info")" != "-" ] && break
  sleep 0.1
done
W7_BATCH="$(awk '{print $3}' "$WORK/hook/s7a/state/worker.info" 2>/dev/null || echo -)"
if [ "$W7_BATCH" = "-" ] || [ -z "$W7_BATCH" ]; then
  log "S7a: no wake started within 30 s (worker.info: $(cat "$WORK/hook/s7a/state/worker.info" 2>/dev/null || echo missing)) — killing the loop, scenario FAILs"
  kill -9 "$HOOK_LOOP_PID" 2>/dev/null || true
  FAIL=$((FAIL + 1)); log "FAIL: S7a: wake started within 30 s (mid-poll kill target)"
else
  log "S7a: wake in flight for batch $W7_BATCH — kill -9 the hook loop (pid $HOOK_LOOP_PID)"
  kill -9 "$HOOK_LOOP_PID" 2>/dev/null || true
fi
sleep 1
kill -0 "$HOOK_LOOP_PID" 2>/dev/null && { log "S7a: hook loop survived kill -9?!"; FAIL=$((FAIL + 1)); } || log "S7a: hook loop dead"
# The orphaned sim worker keeps running and will ack (it is a separate
# process); wait for it, then verify no duplicate wake and a clean queue.
for _ in $(seq 1 20); do [ -s "$SIM_LOG" ] && break; sleep 1; done
log "S7a: sim-worker log after kill: $(cat "$SIM_LOG" 2>/dev/null || echo EMPTY)"
S7A_ACKED1="$(jq -s 'map(.acked) | add // 0' "$SIM_LOG" 2>/dev/null || echo 0)"
S7A_COUNT1="$(jq -s 'map(.count) | add // 0' "$SIM_LOG" 2>/dev/null || echo 0)"
log "S7a: orphaned worker acked $S7A_ACKED1 of $S7A_COUNT1 in its batch"
check "S7a: orphaned worker acked its whole batch (acked == count >= 1)" \
  bash -c "[ \"$S7A_ACKED1\" -ge 1 ] && [ \"$S7A_ACKED1\" = \"$S7A_COUNT1\" ]"
# Next hook run must NOT defer on a stale lock and must wake nothing new.
env KANSO_RELAY_URL="$URL" KANSO_RELAY_TOKEN_FILE="$PETER_TOKEN_FILE" \
  HOOK_BASE_DIR="$WORK/hook/s7a" HATCH_HOOK_RUNTIME="$ROOT/apps/hook/sim-runtime.sh" \
  WAKE_COMMAND=hatch SIM_WORKER_LOG="$SIM_LOG" SIM_WORKER_SH="$ROOT/apps/hook/sim-worker.sh" \
  bash "$ROOT/apps/hook/hook.sh" --once >>"$RUN_LOG" 2>&1
S7A_ACKED2="$(jq -s 'map(.acked) | add // 0' "$SIM_LOG" 2>/dev/null || echo 0)"
check "S7a: no duplicate wake after hook kill (acked total unchanged)" \
  test "$S7A_ACKED2" = "$S7A_ACKED1"
check "S7a: queue empty after recovery" test "$(pending_total)" = "0"

# --- S7b: kill outbox mid-drain ----------------------------------------------
log "=== S7b: kill outbox mid-drain ==="
# Slow reverse proxy: forwards to the real relay with a 3 s delay per
# request, so the drain has a real mid-flight window to be killed in.
cat > "$WORK/slow-proxy.py" <<'PYEOF'
import http.server, http.client, sys, time
UPSTREAM_PORT = int(sys.argv[1])
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n) if n else b''
        time.sleep(3)
        c = http.client.HTTPConnection('localhost', UPSTREAM_PORT, timeout=20)
        c.request('POST', self.path, body=body, headers={'Authorization': self.headers.get('Authorization',''), 'Content-Type': 'application/json'})
        r = c.getresponse(); data = r.read()
        self.send_response(r.status); self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data))); self.end_headers(); self.wfile.write(data)
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(('127.0.0.1', 3199), H).serve_forever()
PYEOF
python3 "$WORK/slow-proxy.py" "$PORT" >>"$RUN_LOG" 2>&1 &
PROXY_PID=$!
sleep 1
OUTBOX_DIR="$WORK/outbox-s7b"; rm -rf "$OUTBOX_DIR"; mkdir -p "$OUTBOX_DIR"
# NOTE: the outbox must send as the SENDER (hanah) so the messages land
# in peter's queue and the cleanup hook genuinely acks them. Sending as
# peter would address them to hanah instead — the spool/drain assertions
# would still hold, but the cleanup ack would be vacuous (runs 2–5).
export RELAY_API_URL="http://127.0.0.1:3199" RELAY_TOKEN="$(cat "$HANAH_TOKEN_FILE")"
export OUTBOX_FILE="$OUTBOX_DIR/outbox.jsonl" OUTBOX_BACKOFF_BASE_SECONDS=1 OUTBOX_BACKOFF_MAX_SECONDS=2
# Spool 3 entries while the relay is "down" (point at a dead port first).
RELAY_API_URL="http://127.0.0.1:3999" bash "$ROOT/apps/hook/outbox.sh" send --thread-id "$THREAD_ID" --text "m5-recov s7b outbox 1" --idempotency-key "$(uuid)" >>"$RUN_LOG" 2>&1
RELAY_API_URL="http://127.0.0.1:3999" bash "$ROOT/apps/hook/outbox.sh" send --thread-id "$THREAD_ID" --text "m5-recov s7b outbox 2" --idempotency-key "$(uuid)" >>"$RUN_LOG" 2>&1
RELAY_API_URL="http://127.0.0.1:3999" bash "$ROOT/apps/hook/outbox.sh" send --thread-id "$THREAD_ID" --text "m5-recov s7b outbox 3" --idempotency-key "$(uuid)" >>"$RUN_LOG" 2>&1
log "S7b: spooled: $(bash "$ROOT/apps/hook/outbox.sh" status)"
MSG_BEFORE="$(db_count "$DB" messages)"
bash "$ROOT/apps/hook/outbox.sh" drain >>"$RUN_LOG" 2>&1 &
DRAIN_PID=$!
sleep 4  # first entry sent (3 s proxy delay), second in flight
log "S7b: killing drain mid-flight (pid $DRAIN_PID); outbox status before kill: $(bash "$ROOT/apps/hook/outbox.sh" status)"
kill -9 "$DRAIN_PID" 2>/dev/null || true
sleep 1
PROC_FILE="${OUTBOX_FILE%.jsonl}.processing"
log "S7b: .processing after kill: $([ -f "$PROC_FILE" ] && wc -l < "$PROC_FILE" || echo 0) lines; spool: $([ -f "$OUTBOX_FILE" ] && wc -l < "$OUTBOX_FILE" || echo 0) lines"
check "S7b: unsent entries survive the kill in .processing/spool" \
  bash -c "[ \$(( $([ -f "$PROC_FILE" ] && wc -l < "$PROC_FILE" || echo 0) + $([ -f "$OUTBOX_FILE" ] && wc -l < "$OUTBOX_FILE" || echo 0) )) -ge 1 ]"
log "S7b: re-running drain to recover"
bash "$ROOT/apps/hook/outbox.sh" drain >>"$RUN_LOG" 2>&1
DRAIN_RC=$?
MSG_AFTER="$(db_count "$DB" messages)"
log "S7b: drain rc=$DRAIN_RC; messages before=$MSG_BEFORE after=$MSG_AFTER (expect +3)"
check "S7b: recovery drain delivers all 3 spooled entries exactly once (+3 messages)" \
  test "$((MSG_AFTER - MSG_BEFORE))" = "3"
check "S7b: outbox fully drained (0 pending, 0 processing)" \
  bash -c "bash $ROOT/apps/hook/outbox.sh status | jq -e '.pending==0 and .processing==0' >/dev/null"
kill "$PROXY_PID" 2>/dev/null || true
unset RELAY_API_URL RELAY_TOKEN OUTBOX_FILE OUTBOX_BACKOFF_BASE_SECONDS OUTBOX_BACKOFF_MAX_SECONDS
# Ack the 3 outbox messages so the queue is clean for S5.
SIM_LOG="$WORK/sim-worker-s7b.log"; : > "$SIM_LOG"
env KANSO_RELAY_URL="$URL" KANSO_RELAY_TOKEN_FILE="$PETER_TOKEN_FILE" \
  HOOK_BASE_DIR="$WORK/hook/s7b" HATCH_HOOK_RUNTIME="$ROOT/apps/hook/sim-runtime.sh" \
  WAKE_COMMAND=hatch SIM_WORKER_LOG="$SIM_LOG" SIM_WORKER_SH="$ROOT/apps/hook/sim-worker.sh" \
  bash "$ROOT/apps/hook/hook.sh" --once >>"$RUN_LOG" 2>&1
check "S7b-cleanup: outbox messages acked" test "$(pending_total)" = "0"

# --- S5: kill -9 API mid-claim + REAL 300 s lease wait (A7) -----------------
log "=== S5: kill -9 API mid-claim, real 300 s lease expiry (A7) ==="
send_dm "m5-recov s5 claim-a" >/dev/null
send_dm "m5-recov s5 claim-b" >/dev/null
CLAIM5="$(curl -s -X POST "$URL/queue/claim" -H "Authorization: Bearer $(cat "$PETER_TOKEN_FILE")" -H 'Content-Type: application/json' -d '{}')"
BATCH5="$(printf '%s' "$CLAIM5" | jq -r '.batchId // empty')"
MSG5_IDS="$(printf '%s' "$CLAIM5" | jq -r '.messages[]?.id')"
log "S5: claimed batch $BATCH5 (2 entries, unacked); killing API with kill -9"
kill9_api
check "S5: API dead after kill -9" bash -c "! curl -sf $URL/health >/dev/null 2>&1"
start_api || { log "S5: API failed to restart"; FAIL=$((FAIL + 1)); }
log "S5: after restart — claimed=$(queue_status_count "$DB" claimed) pending=$(queue_status_count "$DB" pending)"
check "S5: claimed batch survives API kill/restart (2 claimed, same batch)" \
  bash -c "[ \"\$(queue_status_count $DB claimed)\" = \"2\" ] && [ \"\$(psql_db $DB \"SELECT batch_id FROM queue_entries WHERE status='claimed' LIMIT 1;\")\" = \"$BATCH5\" ]"
PROC_BEFORE_S5="$(db_count "$DB" processed_events)"
if [ "$SKIP_LONG_WAIT" = "1" ]; then
  partial "S5: real 300 s wall-clock lease wait SKIPPED (--skip-long-wait); backdating leased_until instead (M3-style simulation)"
  psql_db "$DB" "UPDATE queue_entries SET leased_until = now() - interval '1 second' WHERE batch_id='$BATCH5';" >/dev/null
else
  LEASE_UNTIL="$(psql_db "$DB" "SELECT leased_until FROM queue_entries WHERE batch_id='$BATCH5' LIMIT 1;")"
  log "S5: lease expires at $LEASE_UNTIL — waiting real wall-clock 300 s for expiry"
  sleep 305
  log "S5: wait done at $(date -Iseconds)"
fi
# A queue read requeues expired leases; the hook then re-claims + acks.
# NOTE (M3 §2.3): a requeued entry carries the M2 retry backoff
# (next_retry_at = +10 s for attemptCount 1), so the FIRST re-claim
# right after expiry returns nothing — poll the hook a few times.
SIM_LOG="$WORK/sim-worker-s5.log"; : > "$SIM_LOG"
for _ in $(seq 1 8); do
  env KANSO_RELAY_URL="$URL" KANSO_RELAY_TOKEN_FILE="$PETER_TOKEN_FILE" \
    HOOK_BASE_DIR="$WORK/hook/s5" HATCH_HOOK_RUNTIME="$ROOT/apps/hook/sim-runtime.sh" \
    WAKE_COMMAND=hatch SIM_WORKER_LOG="$SIM_LOG" SIM_WORKER_SH="$ROOT/apps/hook/sim-worker.sh" \
    bash "$ROOT/apps/hook/hook.sh" --once >>"$RUN_LOG" 2>&1
  [ -s "$SIM_LOG" ] && break
  sleep 5
done
log "S5: hook polls done; sim-worker log: $(cat "$SIM_LOG" 2>/dev/null | head -c 400 || echo EMPTY)"
S5_ACKED_IDS="$(jq -r '.message_ids[]' "$SIM_LOG" 2>/dev/null | sort)"
S5_WANT="$(printf '%s\n' $MSG5_IDS | sort)"
log "S5: re-delivered+acked ids: $(printf '%s' "$S5_ACKED_IDS" | tr '\n' ' ')"
check "S5: expired batch requeued and redelivered (same 2 message ids)" \
  bash -c "[ \"$S5_ACKED_IDS\" = \"$S5_WANT\" ]"
IN_LIST="$(printf "'%s'," $MSG5_IDS | sed 's/,$//')"
ATTEMPT="$(psql_db "$DB" "SELECT max(attempt_count) FROM queue_entries WHERE message_id IN ($IN_LIST);")"
log "S5: max attempt_count for the 2 messages: $ATTEMPT (expect 2: first claim + retry)"
PROC_AFTER_S5="$(db_count "$DB" processed_events)"
log "S5: processed_events before=$PROC_BEFORE_S5 after=$PROC_AFTER_S5 (expect +2: exactly one effect per message)"
check "S5: exactly one effect per message (processed_events +2, no duplicate effect)" \
  test "$((PROC_AFTER_S5 - PROC_BEFORE_S5))" = "2"
check "S5: queue empty at end" test "$(pending_total)" = "0"

# --- S2b: p95 after recovery (post-restart latency) --------------------------
log "=== S2b: p95 latency after API restart (recovery context) ==="
stop_api; start_api || { log "S2b: API restart failed"; FAIL=$((FAIL + 1)); }
measure_p95 "postrestart10" 10

# --- Summary ------------------------------------------------------------------
log "=== SUMMARY ==="
log "PASS=$PASS FAIL=$FAIL PARTIAL=$PARTIAL"
log "scratch databases left in place for inspection: $DB, $RESTORE_DB (drop with: sudo -u postgres psql -c 'DROP DATABASE $DB')"
stop_api
if [ "$FAIL" -eq 0 ] && [ "$PARTIAL" -eq 0 ]; then
  log "RESULT: ALL PASS"
  exit 0
else
  log "RESULT: FAIL=$FAIL PARTIAL=$PARTIAL (see FAIL/PARTIAL lines above)"
  exit 1
fi
