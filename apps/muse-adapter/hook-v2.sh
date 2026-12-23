#!/usr/bin/env bash
# KANSO Relay Muse adapter hook v2: detect-only, never claims.
#
# Pending entries stay pending (no lease is burned) until the woken
# worker claims + journals, processes with auto lease renewal, and
# ACKs only after durable completion (claim_journal_ack.py).
#
# Wake atomicity: the whole decide-and-record step runs under an
# flock and the coalesce state is written tmp+rename+fsync BEFORE
# wake, so two hook polls cannot double-wake one pending set, and
# a crash between record and wake only delays the next wake by the
# coalesce window — the messages stay pending, never lost.
#
# Busy/drain: defer only while the busy marker's PID is alive AND
# its heartbeat is fresh. A dead PID or stale heartbeat means the
# worker crashed: clear the stale marker under the lock, RECHECK
# the queue (fresh read), and wake immediately for whatever is
# actually pending now, ignoring coalesce. After a worker drains
# a batch it rechecks/claims again itself (bounded), so remainder
# pending is never stranded behind coalesce.
#
# Logs/payload: counts, result enums, timings and bounded IDs
# only — never message content or the token. Dry-run writes no
# state at all (no mkdir, no lock file, no coalesce record).
#
# Configuration (environment wins over the env file; see README.md):
#   KANSO_RELAY_URL, KANSO_RELAY_TOKEN_FILE, KANSO_ADAPTER_STATE_DIR,
#   KANSO_ADAPTER_ENV_FILE, KANSO_HOOK_COALESCE_SECS (180),
#   KANSO_HOOK_BUSY_TTL_SECS (600), KANSO_HOOK_QUEUE_LIMIT (100),
#   KANSO_HOOK_CURL_TIMEOUT_SECS (5)
set -euo pipefail

ENV_FILE="${KANSO_ADAPTER_ENV_FILE:-$HOME/.config/kanso-relay/muse-adapter.env}"
if [ -f "$ENV_FILE" ]; then
  while IFS='=' read -r key value || [ -n "$key" ]; do
    case "$key" in
      KANSO_ADAPTER_AGENT|KANSO_RELAY_URL|KANSO_RELAY_TOKEN_FILE|\
      KANSO_ADAPTER_STATE_DIR|KANSO_MAIN_CHAT_ID|KANSO_ROUTING_REGISTRY|\
      KANSO_RELAY_MCP_CLIENT|KANSO_HOOK_COALESCE_SECS|\
      KANSO_HOOK_BUSY_TTL_SECS|KANSO_HOOK_QUEUE_LIMIT|\
      KANSO_HOOK_CURL_TIMEOUT_SECS|KANSO_RENEW_INTERVAL_SECS|\
      KANSO_RENEW_MAX|KANSO_PROGRESS_TTL_SECS|KANSO_CLAIM_MAX_BATCHES)
        value="${value%\"}"; value="${value#\"}"
        value="${value%\'}"; value="${value#\'}"
        if [ -z "${!key:-}" ]; then export "$key=$value"; fi
        ;;
    esac
  done < "$ENV_FILE"
fi

# shellcheck disable=SC1091
source "${HATCH_HOOK_RUNTIME:?HATCH_HOOK_RUNTIME is required}"

URL="${KANSO_RELAY_URL:-http://localhost:3000}"; URL="${URL%/}"
TOKEN_FILE="${KANSO_RELAY_TOKEN_FILE:-$HOME/.config/kanso-relay/token}"
STATE_DIR="${KANSO_ADAPTER_STATE_DIR:-$HOME/.kanso-relay/muse-adapter}"
HOOK_STATE="$STATE_DIR/hook-state"
BUSY="$STATE_DIR/busy.json"
COALESCE_SECS="${KANSO_HOOK_COALESCE_SECS:-180}"
BUSY_TTL_SECS="${KANSO_HOOK_BUSY_TTL_SECS:-600}"
QUEUE_LIMIT="${KANSO_HOOK_QUEUE_LIMIT:-100}"
CURL_TIMEOUT_SECS="${KANSO_HOOK_CURL_TIMEOUT_SECS:-5}"
DRY_RUN="${HATCH_HOOK_DRY_RUN:-0}"
START_MS="$(date +%s%3N)"

obs() { # obs <result> <pending_count>
  log "observation" "$(jq -nc --arg r "$1" --argjson n "${2:-0}" \
    --argjson ms "$(( $(date +%s%3N) - START_MS ))" \
    '{kanso_adapter_v2:{result:$r,pending:$n,duration_ms:$ms}}')"
}

# Token: regular mode-600 file only; value never reaches argv/logs.
if [ ! -f "$TOKEN_FILE" ] || [ -L "$TOKEN_FILE" ]; then
  obs "token_file_unreadable" 0; silent "kanso-relay token file unreadable" '{}'
fi
TOKEN_MODE="$(stat -c '%a' "$TOKEN_FILE" 2>/dev/null || echo 777)"
case "$TOKEN_MODE" in
  600|400) ;;
  *) obs "token_insecure" 0; silent "kanso-relay token file mode insecure" '{}' ;;
esac
TOKEN="$(cat "$TOKEN_FILE")"

BODY="$(mktemp)"; trap 'rm -f "$BODY"' EXIT
fetch_pending() { # sets CODE, TOTAL, IDS (bounded, sorted, unique)
  CODE="$(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" | \
    curl -s --max-time "$CURL_TIMEOUT_SECS" -K - -o "$BODY" \
      -w '%{http_code}' \
      "$URL/queue?status=pending&limit=$QUEUE_LIMIT" || echo 000)"
  [ "$CODE" = "200" ] || return 1
  TOTAL="$(jq -r 'if (.total|type)=="number" then .total else -1 end' \
    "$BODY" 2>/dev/null || echo -1)"
  case "$TOTAL" in ''|*[!0-9-]*) TOTAL=-1 ;; esac
  [ "$TOTAL" -ge 0 ] || return 1
  IDS="$(jq -c '[.data[]?.messageId
      | select(type=="string" and test("^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$"))]
    | unique | .[:100]' "$BODY" 2>/dev/null || echo '[]')"
}

if ! fetch_pending; then
  obs "relay_unreachable" 0; silent "relay unreachable" '{}'
fi
if [ "$TOTAL" -eq 0 ]; then
  obs "empty" 0; silent "kanso-relay queue empty" '{}'
fi

# Serialize decide+record; dry-run takes no lock and writes nothing.
if [ "$DRY_RUN" != "1" ]; then
  mkdir -p "$HOOK_STATE"
  exec 9>"$HOOK_STATE/hook.lock"
  flock 9
fi

NOW="$(date +%s)"
RECOVERY=0
if [ -f "$BUSY" ]; then
  BUSY_PID="$(jq -r '.pid // 0' "$BUSY" 2>/dev/null || echo 0)"
  HEARTBEAT_MS="$(jq -r '.heartbeat_ms // .worker_start_ms // 0' \
    "$BUSY" 2>/dev/null || echo 0)"
  case "$BUSY_PID" in ''|*[!0-9]*) BUSY_PID=0 ;; esac
  case "$HEARTBEAT_MS" in ''|*[!0-9]*) HEARTBEAT_MS=0 ;; esac
  AGE=$(( NOW - HEARTBEAT_MS / 1000 ))
  if [ "$BUSY_PID" -gt 0 ] && kill -0 "$BUSY_PID" 2>/dev/null \
     && [ "$AGE" -ge 0 ] && [ "$AGE" -lt "$BUSY_TTL_SECS" ]; then
    obs "worker_busy" "$TOTAL"
    silent "kanso-relay worker busy (${AGE}s), deferring ${TOTAL} pending" '{}'
  fi
  # Stale busy (dead PID or stale heartbeat): worker crashed.
  # Clear it and recheck the queue before deciding — drain/recheck.
  if [ "$DRY_RUN" != "1" ]; then rm -f "$BUSY"; fi
  RECOVERY=1
  if ! fetch_pending; then
    obs "relay_unreachable" 0; silent "relay unreachable" '{}'
  fi
  if [ "$TOTAL" -eq 0 ]; then
    obs "stale_busy_cleared" 0; silent "kanso-relay queue empty" '{}'
  fi
  obs "stale_busy_cleared" "$TOTAL"
fi

LAST_IDS="$(cat "$HOOK_STATE/last_ids.json" 2>/dev/null || echo '[]')"
LAST_WAKE="$(cat "$HOOK_STATE/last_wake_s" 2>/dev/null || echo 0)"
case "$LAST_WAKE" in ''|*[!0-9]*) LAST_WAKE=0 ;; esac
if [ "$RECOVERY" -eq 0 ] && [ "$IDS" = "$LAST_IDS" ] \
   && [ $((NOW - LAST_WAKE)) -lt "$COALESCE_SECS" ]; then
  obs "coalesce" "$TOTAL"; silent "kanso-relay coalesce cooldown" '{}'
fi

if [ "$DRY_RUN" != "1" ]; then
  # Atomic record-before-wake: tmp + rename + fsync, under flock.
  printf '%s' "$IDS" > "$HOOK_STATE/.last_ids.tmp-$$"
  printf '%s' "$NOW" > "$HOOK_STATE/.last_wake.tmp-$$"
  mv "$HOOK_STATE/.last_ids.tmp-$$" "$HOOK_STATE/last_ids.json"
  mv "$HOOK_STATE/.last_wake.tmp-$$" "$HOOK_STATE/last_wake_s"
  sync "$HOOK_STATE" 2>/dev/null || true
fi
PAYLOAD="$(jq -nc --argjson ids "$IDS" --argjson n "$TOTAL" \
  --argjson recovery "$RECOVERY" \
  --arg detected "$(date +%s%3N)" \
  '{pending_message_ids:$ids, count:$n, recovery:($recovery==1),
    detected_at_epoch_ms:$detected, source:"hook-v2-detect-only"}')"
obs "wake" "$TOTAL"
wake "kanso-relay pending batch ready" "$PAYLOAD"
