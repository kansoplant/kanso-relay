#!/usr/bin/env bash
# KANSO Relay — Sender-side local outbox (M3, FR-M10, criterion A13).
#
# When the relay is unreachable, the sender spools the message to a local
# outbox file (JSONL, one full entry per line: threadId + text +
# idempotencyKey) instead of losing it, retries with exponential backoff,
# and drains the spool in order when the relay recovers. Delivery stays
# exactly-once at the storage level via the server-side idempotency key:
# re-sending a spooled entry the relay already stored returns
# `duplicate: true` and is treated as sent, never as a second message.
#
# Crash safety: `drain` moves the spool to a `.processing` file before
# sending anything. If the drain is killed mid-flight, the entries stay
# in `.processing` and the next drain recovers them first (oldest first).
# A successful send removes the entry from `.processing` immediately.
#
# Usage:
#   outbox.sh send  --thread-id <uuid> --text <text> [--idempotency-key <uuid>]
#   outbox.sh drain [--max-attempts <n>]   # 0 = retry forever (default)
#   outbox.sh status
#
# Environment:
#   RELAY_API_URL               relay base URL (default http://localhost:3000)
#   RELAY_TOKEN                 agent Bearer token (required for send/drain)
#   OUTBOX_FILE                 spool file (default <script-dir>/outbox/outbox.jsonl)
#   OUTBOX_BACKOFF_BASE_SECONDS retry backoff start (default 10, same as M2 queue retry)
#   OUTBOX_BACKOFF_MAX_SECONDS  retry backoff cap (default 300)
#   OUTBOX_DRAIN_MAX_ATTEMPTS   attempts per entry in one drain (default 0 = unlimited;
#                               tests set this to bound a drain against a dead relay)
#
# Exit codes: send -> 0 when sent OR safely spooled, 1 when the relay
# permanently rejects the message (4xx other than 429 — spooling would
# retry a bad request forever). drain -> 0 when fully drained, 1 when
# it stopped early with entries left (transient failure).
# Transport: REST only (POST /threads/:id/messages). MCP send is not
# wired here — the hook sends over REST; see ADR-0010 for the MCP
# contract.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELAY_API_URL="${RELAY_API_URL:-http://localhost:3000}"
OUTBOX_FILE="${OUTBOX_FILE:-$SCRIPT_DIR/outbox/outbox.jsonl}"
OUTBOX_BACKOFF_BASE_SECONDS="${OUTBOX_BACKOFF_BASE_SECONDS:-10}"
OUTBOX_BACKOFF_MAX_SECONDS="${OUTBOX_BACKOFF_MAX_SECONDS:-300}"
OUTBOX_DRAIN_MAX_ATTEMPTS="${OUTBOX_DRAIN_MAX_ATTEMPTS:-0}"
PROCESSING_FILE="${OUTBOX_FILE%.jsonl}.processing"

log() { printf '[outbox] %s\n' "$1" >&2; }

outbox_dir() { mkdir -p "$(dirname "$OUTBOX_FILE")"; }

# --- Send one entry to the relay -------------------------------------------
# send_message <thread-id> <payload-json>
# Prints the relay response body on stdout.
# Returns 0 = sent (201, or 200 duplicate), 1 = transient failure
# (unreachable, 429, 5xx — worth retrying), 2 = permanent rejection
# (other 4xx — retrying will never help).
send_message() {
  local thread_id="$1" payload="$2" resp http_code
  resp="$(mktemp)"
  http_code="$(curl -s --max-time 15 -o "$resp" -w '%{http_code}' \
    -X POST "$RELAY_API_URL/threads/$thread_id/messages" \
    -H "Authorization: Bearer ${RELAY_TOKEN:-}" \
    -H 'Content-Type: application/json' \
    -d "$payload" 2>/dev/null || true)"
  cat "$resp"
  rm -f "$resp"
  case "$http_code" in
    200|201) return 0 ;;
    000|429|500|501|502|503|504) return 1 ;;
    *) return 2 ;;
  esac
}

# --- Spool ------------------------------------------------------------------
# spool_entry <entry-json>: append under an exclusive lock.
spool_entry() {
  local entry="$1"
  outbox_dir
  exec 9>>"$OUTBOX_FILE.lock"
  flock 9
  printf '%s\n' "$entry" >> "$OUTBOX_FILE"
  flock -u 9
  exec 9>&-
}

# --- send -------------------------------------------------------------------
cmd_send() {
  local thread_id="" text="" key=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --thread-id) thread_id="${2:-}"; shift 2 ;;
      --text) text="${2:-}"; shift 2 ;;
      --idempotency-key) key="${2:-}"; shift 2 ;;
      *) printf 'outbox: unknown argument: %s\n' "$1" >&2; exit 2 ;;
    esac
  done
  if [ -z "$thread_id" ]; then printf 'outbox: --thread-id is required\n' >&2; exit 2; fi
  if [ -z "$text" ]; then printf 'outbox: --text is required\n' >&2; exit 2; fi
  if [ -z "${RELAY_TOKEN:-}" ]; then printf 'outbox: RELAY_TOKEN is required\n' >&2; exit 2; fi
  if [ -z "$key" ]; then key="$(cat /proc/sys/kernel/random/uuid)"; fi
  local payload entry
  payload="$(jq -nc --arg t "$text" --arg k "$key" '{text: $t, idempotencyKey: $k}')"
  entry="$(jq -nc --arg th "$thread_id" --arg t "$text" --arg k "$key" \
    '{threadId: $th, text: $t, idempotencyKey: $k}')"
  local rc=0
  send_message "$thread_id" "$payload" >/dev/null 2>&1 || rc=$?
  if [ "$rc" -eq 0 ]; then
    jq -nc --arg k "$key" '{status: "sent", idempotencyKey: $k}'
    return 0
  fi
  if [ "$rc" -eq 2 ]; then
    log "relay permanently rejected the message (4xx); not spooling"
    return 1
  fi
  spool_entry "$entry"
  log "relay unreachable, spooled message (idempotencyKey=$key)"
  jq -nc --arg k "$key" '{status: "spooled", idempotencyKey: $k}'
  return 0
}

# --- drain ------------------------------------------------------------------
# Move the spool (+ any stale .processing from a crashed drain) into
# .processing, then send entries in order. On transient exhaustion the
# unprocessed remainder is prepended back to the spool (oldest first)
# and drain exits 1. On full success .processing is removed.
cmd_drain() {
  local max_attempts="$OUTBOX_DRAIN_MAX_ATTEMPTS"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --max-attempts) max_attempts="${2:-}"; shift 2 ;;
      *) printf 'outbox: unknown argument: %s\n' "$1" >&2; exit 2 ;;
    esac
  done
  if [ -z "${RELAY_TOKEN:-}" ]; then printf 'outbox: RELAY_TOKEN is required\n' >&2; exit 2; fi
  outbox_dir

  # Claim the spool (under lock): stale .processing first, then the spool.
  exec 9>>"$OUTBOX_FILE.lock"
  flock 9
  : > "$PROCESSING_FILE.tmp"
  [ -f "$PROCESSING_FILE" ] && cat "$PROCESSING_FILE" >> "$PROCESSING_FILE.tmp"
  [ -f "$OUTBOX_FILE" ] && cat "$OUTBOX_FILE" >> "$PROCESSING_FILE.tmp"
  mv "$PROCESSING_FILE.tmp" "$PROCESSING_FILE"
  : > "$OUTBOX_FILE"
  flock -u 9
  exec 9>&-

  mapfile -t lines < "$PROCESSING_FILE"
  local total="${#lines[@]}" idx=0
  if [ "$total" -eq 0 ]; then
    rm -f "$PROCESSING_FILE"
    jq -nc '{status: "drained", sent: 0, pending: 0}'
    return 0
  fi

  local sent=0
  while [ "$idx" -lt "$total" ]; do
    local line="${lines[$idx]}"
    local thread_id payload
    thread_id="$(jq -r '.threadId // empty' <<<"$line" 2>/dev/null || true)"
    payload="$(jq -c '{text, idempotencyKey}' <<<"$line" 2>/dev/null || true)"
    if [ -z "$thread_id" ] || [ -z "$payload" ] || [ "$payload" = "null" ]; then
      log "dropping corrupt outbox line $((idx + 1)) (unparseable JSON)"
      idx=$((idx + 1))
      continue
    fi
    local attempt=0 backoff="$OUTBOX_BACKOFF_BASE_SECONDS" rc=0
    while :; do
      send_message "$thread_id" "$payload" >/dev/null 2>&1 || rc=$?
      if [ "$rc" -eq 0 ]; then
        sent=$((sent + 1))
        break
      fi
      if [ "$rc" -eq 2 ]; then
        log "dropping permanently rejected entry (idempotencyKey=$(jq -r '.idempotencyKey' <<<"$line"))"
        break
      fi
      attempt=$((attempt + 1))
      if [ "$max_attempts" -gt 0 ] && [ "$attempt" -ge "$max_attempts" ]; then
        # Stop here: prepend this entry and everything after it back
        # to the spool (oldest first), then exit 1.
        exec 9>>"$OUTBOX_FILE.lock"
        flock 9
        {
          printf '%s\n' "${lines[@]:$idx}"
          [ -f "$OUTBOX_FILE" ] && cat "$OUTBOX_FILE"
        } > "$OUTBOX_FILE.tmp"
        mv "$OUTBOX_FILE.tmp" "$OUTBOX_FILE"
        rm -f "$PROCESSING_FILE"
        flock -u 9
        exec 9>&-
        log "relay still unreachable after $attempt attempts; $((total - idx)) entries left spooled"
        jq -nc --argjson s "$sent" --argjson p "$((total - idx))" \
          '{status: "partial", sent: $s, pending: $p}'
        return 1
      fi
      sleep "$backoff"
      backoff=$((backoff * 2))
      [ "$backoff" -gt "$OUTBOX_BACKOFF_MAX_SECONDS" ] && backoff="$OUTBOX_BACKOFF_MAX_SECONDS"
      rc=0
    done
    idx=$((idx + 1))
    # Remove the processed entry from .processing after each send, so a
    # crash here never re-sends more than the in-flight entry (and the
    # server dedups that one by idempotency key anyway).
    if [ "$idx" -lt "$total" ]; then
      printf '%s\n' "${lines[@]:$idx}" > "$PROCESSING_FILE"
    else
      : > "$PROCESSING_FILE"
    fi
  done

  rm -f "$PROCESSING_FILE"
  jq -nc --argjson s "$sent" '{status: "drained", sent: $s, pending: 0}'
  return 0
}

# --- status -----------------------------------------------------------------
cmd_status() {
  outbox_dir
  local pending=0 processing=0
  [ -f "$OUTBOX_FILE" ] && pending="$(wc -l < "$OUTBOX_FILE" | tr -d ' ')"
  [ -f "$PROCESSING_FILE" ] && processing="$(wc -l < "$PROCESSING_FILE" | tr -d ' ')"
  jq -nc --argjson p "$pending" --argjson r "$processing" --arg f "$OUTBOX_FILE" \
    '{pending: $p, processing: $r, file: $f}'
}

case "${1:-}" in
  send) shift; cmd_send "$@" ;;
  drain) shift; cmd_drain "$@" ;;
  status) cmd_status ;;
  *) printf 'Usage: outbox.sh {send|drain|status} ...\n' >&2; exit 2 ;;
esac
