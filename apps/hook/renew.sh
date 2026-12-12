#!/usr/bin/env bash
# KANSO Relay — Lease-renewal heartbeat (M3, ADR-0012, FR-M4).
#
# While a worker processes a claimed batch, this helper keeps the
# batch's 300 s lease alive by calling POST /queue/renew every
# RENEW_INTERVAL_SECONDS (default 150 s — half the lease, so one
# missed call still leaves margin). It stops when the watched worker
# process exits, or immediately when a renew call fails (non-200):
# a failed heartbeat is fail-safe — the lease simply expires and the
# batch is requeued, never held by a dead worker.
#
# Usage:
#   renew.sh --batch-id <uuid> [--pid <worker-pid>] [--interval <seconds>]
#
# Environment:
#   RELAY_API_URL           relay base URL (default http://localhost:3000)
#   KANSO_RELAY_URL         same, hook.sh name (RELAY_API_URL wins)
#   RELAY_TOKEN             agent Bearer token
#   KANSO_RELAY_TOKEN       same, hook.sh name
#   KANSO_RELAY_TOKEN_FILE  file holding the token (hook.sh name;
#                           lowest precedence, as in hook.sh the file
#                           is the installed-hook source)
#   RENEW_INTERVAL_SECONDS  heartbeat interval (default 150; --interval wins)
#
# Who starts this: NOT the hook. On the real harness path the hook
# process exits as soon as `wake` prints its result (ADR-0014), so it
# cannot heartbeat for a worker it does not own and whose PID it never
# learns. The WORKER starts this (or renews once itself) immediately
# at worker start — the 300 s lease runs from CLAIM time, so a wake
# that starts late may have little lease left; the first renew call
# below is immediate and extends a still-live lease to 300 s from
# worker start. A lease already expired at worker start cannot be
# renewed (422): the batch is requeued and re-delivered, and a late
# ack lands in `missing` (ack is bound to batch + live lease).
#   apps/hook/renew.sh --batch-id "$BATCH_ID" --pid "$WORKER_PID" &
#   RENEW_PID=$!
#   ... worker runs ...
#   kill "$RENEW_PID" 2>/dev/null || true
# Without --pid the loop runs until a renew fails or it is killed.
set -uo pipefail

RELAY_API_URL="${RELAY_API_URL:-${KANSO_RELAY_URL:-http://localhost:3000}}"
RELAY_API_URL="${RELAY_API_URL%/}"
RENEW_INTERVAL_SECONDS="${RENEW_INTERVAL_SECONDS:-150}"

BATCH_ID=""
WORKER_PID=""
INTERVAL="$RENEW_INTERVAL_SECONDS"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --batch-id) BATCH_ID="${2:-}"; shift 2 ;;
    --pid) WORKER_PID="${2:-}"; shift 2 ;;
    --interval) INTERVAL="${2:-}"; shift 2 ;;
    *) printf 'renew.sh: unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

if [ -z "$BATCH_ID" ]; then
  printf 'renew.sh: --batch-id is required\n' >&2
  exit 2
fi
RELAY_TOKEN="${RELAY_TOKEN:-${KANSO_RELAY_TOKEN:-}}"
if [ -z "$RELAY_TOKEN" ] && [ -n "${KANSO_RELAY_TOKEN_FILE:-}" ]; then
  [ -f "$KANSO_RELAY_TOKEN_FILE" ] \
    || { printf 'renew.sh: token file not found: %s\n' "$KANSO_RELAY_TOKEN_FILE" >&2; exit 2; }
  RELAY_TOKEN="$(tr -d '[:space:]' < "$KANSO_RELAY_TOKEN_FILE")"
fi
if [ -z "$RELAY_TOKEN" ]; then
  printf 'renew.sh: RELAY_TOKEN, KANSO_RELAY_TOKEN or KANSO_RELAY_TOKEN_FILE is required\n' >&2
  exit 2
fi
if ! [[ "$INTERVAL" =~ ^[0-9]+$ ]] || [ "$INTERVAL" -lt 1 ]; then
  printf 'renew.sh: interval must be a positive integer (seconds)\n' >&2
  exit 2
fi

log() { printf '[renew] %s\n' "$1" >&2; }

BODY="$(jq -nc --arg bid "$BATCH_ID" '{batchId: $bid}')"

while :; do
  if [ -n "$WORKER_PID" ] && ! kill -0 "$WORKER_PID" 2>/dev/null; then
    log "worker $WORKER_PID exited, heartbeat stopping"
    exit 0
  fi
  resp="$(mktemp)"
  http_code="$(curl -sS --max-time 10 -o "$resp" -w '%{http_code}' \
    -X POST "$RELAY_API_URL/queue/renew" \
    -H "Authorization: Bearer $RELAY_TOKEN" \
    -H 'Content-Type: application/json' \
    -d "$BODY" 2>/dev/null || echo '000')"
  if [ "$http_code" != "200" ]; then
    log "renew failed for batch $BATCH_ID (http=$http_code): $(cat "$resp" 2>/dev/null | head -c 300)"
    rm -f "$resp"
    exit 1
  fi
  log "renewed batch $BATCH_ID (http=200)"
  rm -f "$resp"
  sleep "$INTERVAL"
done
