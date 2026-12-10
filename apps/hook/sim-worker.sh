#!/usr/bin/env bash
# KANSO Relay — Simulated worker (M5 failure-recovery verification only).
#
# A synchronous stand-in for a real agent worker: given the hook's wake
# payload (IDs only), it reads the claimed messages through the MCP
# `inbox` tool (status=claimed — the same read path a real worker uses),
# verifies every payload message ID is present, then acks them through
# the MCP `ack` tool. It records one JSON timing line per wake to
# $SIM_WORKER_LOG (wake_start / inbox_read / ack timestamps, all epoch
# ms) so latency and exactly-once behaviour can be measured from real
# runs. It processes nothing else and makes no model call.
#
# Usage (as WAKE_COMMAND or from the simulated Hatch runtime):
#   KANSO_RELAY_URL=http://localhost:3101 \
#   KANSO_RELAY_TOKEN_FILE=/path/to/token \
#   SIM_WORKER_LOG=/path/to/sim-worker.log \
#   SIM_WORKER_DELAY_MS=200 \
#   bash apps/hook/sim-worker.sh '<payload-json>'
#
# Exit 0 = all payload message IDs read via MCP inbox and acked.
# Exit 1 = inbox missed an ID, or the ack failed (batch stays claimed;
# the server-side lease requeues it — see ADR-0011).
set -euo pipefail

URL="${KANSO_RELAY_URL:-http://localhost:3000}"
LOG="${SIM_WORKER_LOG:-./sim-worker.log}"
DELAY_MS="${SIM_WORKER_DELAY_MS:-0}"

TOKEN=""
if [ -n "${KANSO_RELAY_TOKEN_FILE:-}" ]; then
  [ -f "$KANSO_RELAY_TOKEN_FILE" ] || { echo "sim-worker: token file not found" >&2; exit 2; }
  TOKEN="$(tr -d '[:space:]' < "$KANSO_RELAY_TOKEN_FILE")"
elif [ -n "${KANSO_RELAY_TOKEN:-}" ]; then
  TOKEN="$KANSO_RELAY_TOKEN"
else
  echo "sim-worker: set KANSO_RELAY_TOKEN or KANSO_RELAY_TOKEN_FILE" >&2
  exit 2
fi
[ -n "$TOKEN" ] || { echo "sim-worker: agent token is empty" >&2; exit 2; }

PAYLOAD="${1:-}"
[ -n "$PAYLOAD" ] || { echo "sim-worker: payload JSON argument required" >&2; exit 2; }

now_ms() { date +%s%3N; }

BATCH_ID="$(printf '%s' "$PAYLOAD" | jq -r '.batch_id // empty')"
COUNT="$(printf '%s' "$PAYLOAD" | jq -r '.count // 0')"
MSG_IDS="$(printf '%s' "$PAYLOAD" | jq -c '.message_ids // []')"
[ -n "$BATCH_ID" ] || { echo "sim-worker: payload has no batch_id" >&2; exit 2; }

T0="$(now_ms)"

# --- MCP tools/call (inbox, status=claimed) -------------------------------
# The MCP endpoint may answer plain JSON or SSE; normalise both.
mcp_call() { # $1 = tool name, $2 = arguments JSON
  local name="$1" args="$2" body resp
  body="$(jq -nc --arg n "$name" --argjson a "$args" \
    '{jsonrpc:"2.0", id:1, method:"tools/call", params:{name:$n, arguments:$a}}')"
  resp="$(curl -s --max-time 15 -X POST "$URL/mcp" \
    -H "Authorization: Bearer $TOKEN" \
    -H 'Accept: application/json, text/event-stream' \
    -H 'Content-Type: application/json' -d "$body")"
  if grep -q '^data:' <<<"$resp"; then
    resp="$(grep '^data:' <<<"$resp" | tail -n 1 | sed 's/^data: //')"
  fi
  printf '%s' "$resp"
}

INBOX_RAW="$(mcp_call inbox '{"status":"claimed","limit":100}')"
INBOX="$(printf '%s' "$INBOX_RAW" | jq -r '.result.content[0].text // empty' 2>/dev/null || true)"
if [ -z "$INBOX" ]; then
  echo "sim-worker: inbox call failed for batch $BATCH_ID: $(printf '%s' "$INBOX_RAW" | head -c 300)" >&2
  exit 1
fi
T1="$(now_ms)"

FOUND="$(printf '%s' "$INBOX" | jq -r --argjson want "$MSG_IDS" \
  '[.messages[]?.id // empty] as $got | ($want | map(select(. as $m | $got | index($m))) | length)')"
[ "$FOUND" = "$COUNT" ] || {
  echo "sim-worker: inbox found $FOUND of $COUNT payload ids (batch $BATCH_ID)" >&2
  exit 1
}

# Simulated processing time (default 0 — the worker is otherwise instant).
if [ "$DELAY_MS" -gt 0 ]; then sleep "$(python3 -c "print($DELAY_MS/1000)")"; fi

ACK_RAW="$(mcp_call ack "{\"messageIds\": $MSG_IDS}")"
ACKED="$(printf '%s' "$ACK_RAW" | jq -r '.result.content[0].text // empty' 2>/dev/null | jq -r '.acked // empty' 2>/dev/null || true)"
T2="$(now_ms)"
if [ -z "$ACKED" ]; then
  echo "sim-worker: ack call failed for batch $BATCH_ID: $(printf '%s' "$ACK_RAW" | head -c 300)" >&2
  exit 1
fi
ACKED_N="$(printf '%s' "$ACKED" | jq -r 'length' 2>/dev/null || echo 0)"

printf '%s\n' "$(jq -nc \
  --arg bid "$BATCH_ID" --argjson count "$COUNT" \
  --argjson msg_ids "$MSG_IDS" \
  --argjson wake_start "$T0" --argjson inbox_ms "$T1" --argjson ack_ms "$T2" \
  --argjson found "$FOUND" --argjson acked "$ACKED_N" \
  '{batch_id:$bid, count:$count, message_ids:$msg_ids, wake_start_ms:$wake_start, inbox_read_ms:$inbox_ms, ack_ms:$ack_ms, inbox_found:$found, acked:$acked, status:"ok"}')" >> "$LOG"
exit 0
