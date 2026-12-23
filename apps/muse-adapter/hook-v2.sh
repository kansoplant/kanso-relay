#!/usr/bin/env bash
# KANSO Relay Muse adapter hook v2: detect-only, never claims.
#
# Pending entries stay pending (no lease is burned) until the woken
# worker itself claims + journals + ACKs via claim_journal_ack.py.
# Coalesce: one wake per pending set inside the cooldown window.
# Presence: defer while the worker busy marker is fresh, so a worker
# already processing is not woken again for the same queue.
#
# Configuration (environment wins over the env file; see README.md):
#   KANSO_RELAY_URL             default http://localhost:3000
#   KANSO_RELAY_TOKEN_FILE      default ~/.config/kanso-relay/token
#   KANSO_ADAPTER_STATE_DIR     default ~/.kanso-relay/muse-adapter
#   KANSO_ADAPTER_ENV_FILE      default ~/.config/kanso-relay/muse-adapter.env
#   KANSO_HOOK_COALESCE_SECS    default 180
#   KANSO_HOOK_BUSY_TTL_SECS    default 600
#   KANSO_HOOK_QUEUE_LIMIT      default 100
#   KANSO_HOOK_CURL_TIMEOUT_SECS default 5
# The harness provides HATCH_HOOK_RUNTIME (wake/silent/log) and may
# set HATCH_HOOK_DRY_RUN=1, in which case no state is written.
set -euo pipefail

# Parse whitelisted KEY=VALUE lines from the env file; never source it.
ENV_FILE="${KANSO_ADAPTER_ENV_FILE:-$HOME/.config/kanso-relay/muse-adapter.env}"
if [ -f "$ENV_FILE" ]; then
  while IFS='=' read -r key value || [ -n "$key" ]; do
    case "$key" in
      KANSO_RELAY_URL|KANSO_RELAY_TOKEN_FILE|KANSO_ADAPTER_STATE_DIR|\
      KANSO_MAIN_CHAT_ID|KANSO_ROUTING_REGISTRY|KANSO_RELAY_MCP_CLIENT|\
      KANSO_HOOK_COALESCE_SECS|KANSO_HOOK_BUSY_TTL_SECS|\
      KANSO_HOOK_QUEUE_LIMIT|KANSO_HOOK_CURL_TIMEOUT_SECS)
        value="${value%\"}"; value="${value#\"}"
        value="${value%\'}"; value="${value#\'}"
        if [ -z "${!key:-}" ]; then export "$key=$value"; fi
        ;;
    esac
  done < "$ENV_FILE"
fi

# shellcheck disable=SC1091
source "${HATCH_HOOK_RUNTIME:?HATCH_HOOK_RUNTIME is required}"

URL="${KANSO_RELAY_URL:-http://localhost:3000}"
URL="${URL%/}"
TOKEN_FILE="${KANSO_RELAY_TOKEN_FILE:-$HOME/.config/kanso-relay/token}"
STATE_DIR="${KANSO_ADAPTER_STATE_DIR:-$HOME/.kanso-relay/muse-adapter}"
HOOK_STATE="$STATE_DIR/hook-state"
BUSY="$STATE_DIR/busy.json"
COALESCE_SECS="${KANSO_HOOK_COALESCE_SECS:-180}"
BUSY_TTL_SECS="${KANSO_HOOK_BUSY_TTL_SECS:-600}"
QUEUE_LIMIT="${KANSO_HOOK_QUEUE_LIMIT:-100}"
CURL_TIMEOUT_SECS="${KANSO_HOOK_CURL_TIMEOUT_SECS:-5}"
mkdir -p "$HOOK_STATE"

if [ ! -r "$TOKEN_FILE" ]; then
  log "observation" '{"kanso_adapter_v2":"token_file_unreadable"}'
  silent "kanso-relay token file unreadable" '{}'
fi
TOKEN="$(tr -d ' \n' < "$TOKEN_FILE")"
BODY="$(mktemp)"
trap 'rm -f "$BODY"' EXIT
CODE="$(curl -s --max-time "$CURL_TIMEOUT_SECS" -o "$BODY" \
  -w '%{http_code}' -H "Authorization: Bearer $TOKEN" \
  "$URL/queue?status=pending&limit=$QUEUE_LIMIT" || echo 000)"
if [ "$CODE" != "200" ]; then
  log "observation" "{\"kanso_adapter_v2_queue_http\":\"$CODE\"}"
  silent "relay unreachable" '{}'
fi

TOTAL="$(jq -r '.total // 0' "$BODY")"
case "$TOTAL" in
  ''|*[!0-9]*) silent "kanso-relay queue response unreadable" '{}' ;;
esac
if [ "$TOTAL" -eq 0 ]; then
  silent "kanso-relay queue empty" '{}'
fi

NOW="$(date +%s)"
if [ -f "$BUSY" ]; then
  START_MS="$(jq -r '.worker_start_ms // 0' "$BUSY" 2>/dev/null || echo 0)"
  case "$START_MS" in ''|*[!0-9]*) START_MS=0 ;; esac
  AGE=$(( NOW - START_MS / 1000 ))
  if [ "$AGE" -ge 0 ] && [ "$AGE" -lt "$BUSY_TTL_SECS" ]; then
    silent "kanso-relay worker busy (${AGE}s), deferring ${TOTAL} pending" '{}'
  fi
fi

# Coalesce on the first page of pending ids; count reports the total.
IDS="$(jq -c '[.data[]?.messageId] | sort' "$BODY")"
LAST_IDS="$(cat "$HOOK_STATE/last_ids.json" 2>/dev/null || echo '[]')"
LAST_WAKE="$(cat "$HOOK_STATE/last_wake_s" 2>/dev/null || echo 0)"
case "$LAST_WAKE" in ''|*[!0-9]*) LAST_WAKE=0 ;; esac
if [ "$IDS" = "$LAST_IDS" ] && [ $((NOW - LAST_WAKE)) -lt "$COALESCE_SECS" ]; then
  silent "kanso-relay coalesce cooldown" '{}'
fi

if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
  printf '%s' "$IDS" > "$HOOK_STATE/last_ids.json"
  printf '%s' "$NOW" > "$HOOK_STATE/last_wake_s"
fi
PAYLOAD="$(jq -nc --argjson ids "$IDS" --argjson n "$TOTAL" \
  --arg detected "$(date +%s%3N)" \
  '{pending_message_ids:$ids, count:$n,
    detected_at_epoch_ms:$detected, source:"hook-v2-detect-only"}')"
wake "kanso-relay pending batch ready" "$PAYLOAD"
