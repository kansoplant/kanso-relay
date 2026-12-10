#!/usr/bin/env bash
# KANSO Relay — Native Hook: wake-on-event (real relay transport, M3).
#
# Polls the agent's own relay queue over REST (GET /queue, POST
# /queue/claim), claims all pending entries as ONE batch and wakes the
# worker EXACTLY ONCE per batch. Makes no AI model call; an empty queue
# is silent (0 token when idle). Message content is NEVER logged and
# NEVER leaves the relay except inside the wake payload's IDs — the
# worker reads content itself via the MCP inbox after waking.
#
# Serialisation (FR-W4, ADR-0011 as corrected by ADR-0014): the hook
# holds an exclusive flock on state/worker.lock for the poll cycle
# only. On the real harness path the runtime's `wake` prints
# HATCH_HOOK_RESULT and exits the process at once, so the flock is
# released immediately and does NOT span the worker run; a second hook
# instance that finds the lock held exits immediately without polling
# or claiming — the pending entries stay `pending` on the server and
# are claimed on the next poll. Worker-run serialisation on the real
# path therefore rests on the server-side atomic claim + 300 s lease
# and the local seen dedup, not on the flock; whether the harness
# itself queues wakes while a worker runs is still unverified
# (ADR-0014). No local pending queue (a local queue would risk loss
# when a lease expires or the hook restarts).
#
# Dedup (FR-W3): the server's processed registry + idempotent ack (M2)
# is the primary dedup. Locally, state/seen.txt records
# "<epoch_seconds> <message_id>" BEFORE dispatching the wake and
# suppresses re-delivery of the same message ID inside one lease window
# (HOOK_SEEN_TTL_SECONDS, default 240 < 300 s lease). A re-delivery
# after the lease expired is a legitimate retry and IS woken again.
# The "before" matters: on the real harness the runtime's `wake`
# prints HATCH_HOOK_RESULT and exits the process at once, so no code
# after the wake call ever runs there — recording after the call left
# seen.txt permanently empty. See the dispatch note in run_cycle.
#
# SOURCE (PoC semantics reused, verified 2026-12-07):
#   - Consume + dedup: ~/hooks/scripts/poc-realtime-wake-test.sh
#     (~/workspace/operations/agent-state/poc-realtime/). Poll 10 s,
#     silent when idle, suppress re-seen ids.
#   - Batch: ~/hooks/scripts/poc-gateway-batch.sh
#     (~/workspace/operations/agent-state/poc-gateway/). Claim ALL
#     pending as ONE batch, wake exactly once per batch.
#
# DIFFERENCES vs M1: the M1 hook consumed local JSON files in queue/;
# this hook talks to the real relay over HTTPS. The file queue is gone.
# state/seen.txt changed format (bare IDs -> "<epoch> <id>"); old
# bare-ID lines are treated as expired (safe direction: may wake once
# more, never loses a message).
#
# Usage:
#   hook.sh [--once]           one poll cycle (default; what the Hatch
#                              runtime or cron invokes per poll)
#   hook.sh --loop             run forever, sleeping
#                              HOOK_POLL_INTERVAL_SECONDS between cycles
#   hook.sh --help             usage
#
# Environment:
#   KANSO_RELAY_URL            relay base URL, default http://localhost:3000
#   KANSO_RELAY_TOKEN          agent Bearer token (plaintext, never logged)
#   KANSO_RELAY_TOKEN_FILE     file holding the token (preferred over env;
#                              readable only by the agent user)
#   HOOK_BASE_DIR              state dir (state/, results/); default: this
#                              script's directory. ONE DIR PER AGENT.
#   HOOK_POLL_INTERVAL_SECONDS poll interval in --loop mode, default 10
#   HOOK_HTTP_TIMEOUT_SECONDS  per-request curl timeout, default 5
#   HOOK_SEEN_TTL_SECONDS      local dedup window, default 240 (< 300 s lease)
#   HOOK_SEEN_MAX_LINES        seen.txt cap, default 10000 (trimmed to 5000)
#   HOOK_FALLBACK_MODE=1       fallback mode (FR-W6, ADR-0016): act ONLY on
#                              STALE pending work. After GET /queue, the
#                              hook compares the age of the OLDEST pending
#                              entry against HOOK_STALE_AFTER_SECONDS
#                              (default 60): younger -> silent, claim
#                              nothing (the primary hook owns the queue);
#                              older -> claim + wake as usual. A second
#                              hook definition polls this mode every 60 s
#                              (apps/hook/kanso-relay-fallback-hook.sh).
#                              Default 0 (primary mode: claim at once).
#   HOOK_STALE_AFTER_SECONDS   staleness threshold in fallback mode,
#                              default 60. The primary polls every 10 s, so
#                              60 s means the primary missed >= 6 polls.
#                              Degraded detection latency is therefore
#                              60-120 s (threshold + 60 s poll interval).
#   WAKE_COMMAND               how to wake the worker:
#                                unset  -> test mode: append the payload to
#                                          results/wakes.jsonl (default)
#                                hatch  -> call the Hatch runtime's `wake`
#                                          function (HATCH_HOOK_RUNTIME must
#                                          be sourced and provide `wake`)
#                                <path> -> executable run as
#                                          <path> '<payload-json>'; it MUST
#                                          be synchronous: return only when
#                                          the worker is done, otherwise the
#                                          serialisation lock is released
#                                          early and a second worker may start
#                              The payload is {batch_id, entry_ids[],
#                              message_ids[], count, detected_at_epoch_ms,
#                              lease_seconds, source} where source is
#                              "hook" (primary) or "fallback" (ADR-0016).
#   HATCH_HOOK_RUNTIME         path to the Hatch hook runtime (optional;
#                              sourced for real `silent`/`log` functions)
#   HATCH_HOOK_DRY_RUN=1       report pending count, claim/wake nothing
#
# Exit codes: 0 = cycle done (including silent, busy-defer, relay
# unreachable, HTTP error — none of these is a hook crash); 2 = config
# error (no token, bad WAKE_COMMAND, curl/jq missing, bad argument).
# Transient failures are logged and retried on the next poll; the
# server-side lease (300 s) recovers claimed-but-unwoken batches.
set -euo pipefail

HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK_BASE_DIR="${HOOK_BASE_DIR:-$HOOK_DIR}"
KANSO_RELAY_URL="${KANSO_RELAY_URL:-http://localhost:3000}"
KANSO_RELAY_URL="${KANSO_RELAY_URL%/}"
HOOK_POLL_INTERVAL_SECONDS="${HOOK_POLL_INTERVAL_SECONDS:-10}"
HOOK_HTTP_TIMEOUT_SECONDS="${HOOK_HTTP_TIMEOUT_SECONDS:-5}"
HOOK_SEEN_TTL_SECONDS="${HOOK_SEEN_TTL_SECONDS:-240}"
HOOK_SEEN_MAX_LINES="${HOOK_SEEN_MAX_LINES:-10000}"
HOOK_FALLBACK_MODE="${HOOK_FALLBACK_MODE:-0}"
HOOK_STALE_AFTER_SECONDS="${HOOK_STALE_AFTER_SECONDS:-60}"
case "$HOOK_STALE_AFTER_SECONDS" in '' | *[!0-9]*) HOOK_STALE_AFTER_SECONDS=60 ;; esac
# Origin tag carried in the wake payload (observability): "hook" for the
# primary hook, "fallback" for the staleness-gated fallback (ADR-0016).
if [ "$HOOK_FALLBACK_MODE" = "1" ]; then HOOK_SOURCE="fallback"; else HOOK_SOURCE="hook"; fi
WAKE_COMMAND="${WAKE_COMMAND:-}"

STATE_DIR="$HOOK_BASE_DIR/state"
RESULTS_DIR="$HOOK_BASE_DIR/results"
SEEN="$STATE_DIR/seen.txt"
LOCK_FILE="$STATE_DIR/worker.lock"
WORKER_INFO="$STATE_DIR/worker.info"
WAKES="$RESULTS_DIR/wakes.jsonl"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

# --- Hook runtime: real one if available, local fallback otherwise. ---
if [ -n "${HATCH_HOOK_RUNTIME:-}" ] && [ -f "${HATCH_HOOK_RUNTIME:-}" ]; then
  # shellcheck disable=SC1090
  source "$HATCH_HOOK_RUNTIME"
else
  # Local fallback (standalone testing). `wake` here is only used when
  # WAKE_COMMAND=hatch; the default file mode appends to wakes.jsonl.
  log() { printf '[hook] %s %s\n' "$1" "$2" >&2; }
  silent() { printf '[hook] silent: %s\n' "$1" >&2; }
fi

# --- Config validation (before any network or state change). ---
command -v curl >/dev/null 2>&1 || { echo 'hook: curl not found' >&2; exit 2; }
command -v jq >/dev/null 2>&1 || { echo 'hook: jq not found' >&2; exit 2; }

TOKEN=""
if [ -n "${KANSO_RELAY_TOKEN_FILE:-}" ]; then
  [ -f "$KANSO_RELAY_TOKEN_FILE" ] \
    || { echo "hook: token file not found: $KANSO_RELAY_TOKEN_FILE" >&2; exit 2; }
  TOKEN="$(tr -d '[:space:]' < "$KANSO_RELAY_TOKEN_FILE")"
elif [ -n "${KANSO_RELAY_TOKEN:-}" ]; then
  TOKEN="$KANSO_RELAY_TOKEN"
else
  echo 'hook: no agent token: set KANSO_RELAY_TOKEN or KANSO_RELAY_TOKEN_FILE' >&2
  exit 2
fi
[ -n "$TOKEN" ] || { echo 'hook: agent token is empty' >&2; exit 2; }

if [ "$WAKE_COMMAND" = "hatch" ]; then
  declare -F wake >/dev/null 2>&1 \
    || { echo 'hook: WAKE_COMMAND=hatch but no runtime `wake` function (set HATCH_HOOK_RUNTIME)' >&2; exit 2; }
elif [ -n "$WAKE_COMMAND" ]; then
  [ -x "$WAKE_COMMAND" ] \
    || { echo "hook: WAKE_COMMAND is not executable: $WAKE_COMMAND" >&2; exit 2; }
fi

mkdir -p "$STATE_DIR" "$RESULTS_DIR"
touch "$SEEN"

now_ms() { date +%s%3N; }
now_s() { date +%s; }

# --- Local dedup: seen.txt lines "<epoch_seconds> <message_id>". ---
# is_seen <message_id> -> 0 if seen within HOOK_SEEN_TTL_SECONDS.
is_seen() {
  local id="$1" now ts entry
  now="$(now_s)"
  while IFS=' ' read -r ts entry || [ -n "${entry:-}" ]; do
    [ "${entry:-}" = "$id" ] || continue
    case "${ts:-}" in '' | *[!0-9]*) continue ;; esac # old bare-ID line: expired
    if [ $((now - ts)) -lt "$HOOK_SEEN_TTL_SECONDS" ]; then return 0; fi
  done < "$SEEN"
  return 1
}

# record_seen <message_id>... — append with now, keep the file bounded.
record_seen() {
  local now id lines
  now="$(now_s)"
  for id in "$@"; do printf '%s %s\n' "$now" "$id" >> "$SEEN"; done
  lines="$(wc -l < "$SEEN")"
  if [ "$lines" -gt "$HOOK_SEEN_MAX_LINES" ]; then
    tail -n 5000 "$SEEN" > "$SEEN.tmp" && mv "$SEEN.tmp" "$SEEN"
  fi
}

# remove_seen <message_id>... — drop seen entries for these IDs.
# Used only when dispatch_wake returned a failure (see run_cycle):
# the batch was NOT woken, so seen must mean "woken", not "attempted".
# A failure to remove is safe, not fatal: the TTL backstop below still
# lets the batch be re-woken after the lease expires, so this function
# always returns 0.
remove_seen() {
  local ids="$*"
  [ -n "$ids" ] || return 0
  awk -v ids="$ids" '
    BEGIN { n = split(ids, want, " "); for (i = 1; i <= n; i++) drop[want[i]] = 1 }
    { if (!($2 in drop)) print }
  ' "$SEEN" > "$SEEN.rm.tmp" && mv "$SEEN.rm.tmp" "$SEEN" || true
  return 0
}

# --- Relay HTTP (never log bodies: claim responses contain message text). ---
# oldest_pending_age_s <queue-body-file> — age in seconds of the oldest
# pending entry (minimum createdAt across .data[]; GET /queue is ordered
# createdAt ASC, but the minimum is computed defensively), or -1 when the
# age cannot be determined (no entries, missing/unparseable createdAt).
# Callers treat -1 as STALE: failing toward delivery is safe
# (at-least-once; worst case one worker turn for a batch the primary
# would have claimed), while failing toward silence could strand a batch
# forever if the primary is down. Used only in fallback mode (ADR-0016).
oldest_pending_age_s() {
  local body_file="$1" now oldest_epoch ts ts_epoch
  now="$(now_s)"
  oldest_epoch=""
  while IFS= read -r ts; do
    [ -n "$ts" ] || continue
    ts_epoch="$(date -d "$ts" +%s 2>/dev/null || echo '')"
    case "$ts_epoch" in '' | *[!0-9]*) printf '%s' "-1"; return 0 ;; esac
    if [ -z "$oldest_epoch" ] || [ "$ts_epoch" -lt "$oldest_epoch" ]; then
      oldest_epoch="$ts_epoch"
    fi
  done <<< "$(jq -r '.data[]?.createdAt // empty' "$body_file" 2>/dev/null || true)"
  if [ -z "$oldest_epoch" ]; then printf '%s' "-1"; return 0; fi
  printf '%s' "$((now - oldest_epoch))"
}

# api_get_queue <body_file> — prints the HTTP status, or 000 on transport error.
api_get_queue() {
  local body_file="$1" code
  code="$(curl -s --max-time "$HOOK_HTTP_TIMEOUT_SECONDS" -o "$body_file" \
    -w '%{http_code}' -H "Authorization: Bearer $TOKEN" \
    "$KANSO_RELAY_URL/queue?status=pending&limit=100")" || code="000"
  printf '%s' "${code:-000}"
}

# api_claim <body_file> — prints the HTTP status, or 000 on transport error.
api_claim() {
  local body_file="$1" code
  code="$(curl -s --max-time "$HOOK_HTTP_TIMEOUT_SECONDS" -o "$body_file" \
    -w '%{http_code}' -X POST -H "Authorization: Bearer $TOKEN" \
    -H 'Content-Type: application/json' -d '{}' \
    "$KANSO_RELAY_URL/queue/claim")" || code="000"
  printf '%s' "${code:-000}"
}

# dispatch_wake <payload-json> — synchronous; returns the wake command's status.
dispatch_wake() {
  local payload="$1"
  if [ -z "$WAKE_COMMAND" ]; then
    printf '%s\n' "$payload" >> "$WAKES"
    return 0
  fi
  if [ "$WAKE_COMMAND" = "hatch" ]; then
    wake "kanso-relay batch ready" "$payload"
    return $?
  fi
  "$WAKE_COMMAND" "$payload"
}

# run_cycle — one poll cycle. Returns 0 on every handled outcome.
run_cycle() {
  local queue_body claim_body code total pending_ids new_ids
  local batch_id claim_count lease_seconds detected_ms payload
  local new_ids_json entry_ids_json
  queue_body="$TMP_DIR/queue.json"
  claim_body="$TMP_DIR/claim.json"

  # Serialisation: hold the worker lock for the whole cycle, wake included.
  # Another hook/fallback instance that finds it held defers (exits 0).
  # The OS releases the flock if this process dies, so a crash can never
  # leave a stale lock behind.
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    exec 9>&-
    silent "kanso-relay worker busy, deferring poll" '{}'
    return 0
  fi
  printf '%s %s %s\n' "$$" "$(now_s)" "-" > "$WORKER_INFO"

  # Dry run: report only, never claim or wake, never hold the lock long.
  if [ "${HATCH_HOOK_DRY_RUN:-0}" = "1" ]; then
    code="$(api_get_queue "$queue_body")"
    if [ "$code" = "200" ]; then
      total="$(jq -r '.total // 0' "$queue_body" 2>/dev/null || echo 0)"
      silent "kanso-relay dry-run: would wake for pending batch" \
        "$(jq -nc --argjson n "${total:-0}" '{pending: $n}')"
    else
      log "observation" "{\"kanso_relay_dry_run_http\":\"$code\"}"
    fi
    exec 9>&-
    return 0
  fi

  code="$(api_get_queue "$queue_body")"
  if [ "$code" != "200" ]; then
    if [ "$code" = "000" ]; then
      log "observation" '{"kanso_relay_relay_unreachable":true}'
    else
      log "observation" "{\"kanso_relay_queue_http\":\"$code\"}"
    fi
    exec 9>&-
    return 0
  fi

  total="$(jq -r '.total // 0' "$queue_body" 2>/dev/null || echo 0)"
  case "${total:-0}" in '' | *[!0-9]*) total=0 ;; esac
  if [ "$total" -eq 0 ]; then
    silent "kanso-relay queue empty" '{}'
    exec 9>&-
    return 0
  fi

  # Fallback mode (FR-W6, ADR-0016): act ONLY on stale pending work.
  # The primary hook polls every 10 s and claims within ~10 s of arrival,
  # so a pending entry younger than HOOK_STALE_AFTER_SECONDS belongs to
  # the primary — claiming it would steal work from a healthy hook and
  # spend a worker turn for nothing. The gate looks at the OLDEST pending
  # entry: if it is fresh, everything is fresh and the primary owns the
  # queue; if it is stale, the primary has missed >= 6 polls and the
  # fallback claims the whole batch (claim takes ALL pending as one
  # batch, so fresh entries ride along with the stale one — correct,
  # they would otherwise wait for the next fallback tick anyway).
  # An undeterminable age (-1) is treated as stale (fail-safe toward
  # delivery; see oldest_pending_age_s). No claim, no seen write, no
  # wake happens on the fresh path — an idle fallback costs zero quota.
  if [ "$HOOK_FALLBACK_MODE" = "1" ]; then
    oldest_age_s="$(oldest_pending_age_s "$queue_body")"
    if [ "$oldest_age_s" -ge 0 ] && [ "$oldest_age_s" -lt "$HOOK_STALE_AFTER_SECONDS" ]; then
      silent "kanso-relay fallback: queue fresh (oldest ${oldest_age_s}s < ${HOOK_STALE_AFTER_SECONDS}s), primary owns it" '{}'
      exec 9>&-
      return 0
    fi
    log "observation" "$(jq -nc --argjson pending "$total" --argjson age "$oldest_age_s" \
      '{kanso_relay_fallback_stale_batch: {pending: $pending, oldest_age_s: $age}}')"
  fi

  # Pre-filter: skip the claim entirely when every pending message was
  # already woken inside the dedup window (re-delivery, not a new batch).
  pending_ids="$(jq -r '.data[]?.messageId // empty' "$queue_body" 2>/dev/null || true)"
  new_ids=()
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    is_seen "$id" || new_ids+=("$id")
  done <<< "$pending_ids"
  if [ "${#new_ids[@]}" -eq 0 ]; then
    silent "kanso-relay no new events (all duplicates in dedup window)" '{}'
    exec 9>&-
    return 0
  fi

  code="$(api_claim "$claim_body")"
  if [ "$code" != "200" ]; then
    if [ "$code" = "000" ]; then
      log "observation" '{"kanso_relay_relay_unreachable":true}'
    else
      log "observation" "{\"kanso_relay_claim_http\":\"$code\"}"
    fi
    exec 9>&-
    return 0
  fi

  batch_id="$(jq -r '.batchId // empty' "$claim_body" 2>/dev/null || true)"
  claim_count="$(jq -r '.count // 0' "$claim_body" 2>/dev/null || echo 0)"
  lease_seconds="$(jq -r '.leaseSeconds // 300' "$claim_body" 2>/dev/null || echo 300)"
  case "${claim_count:-0}" in '' | *[!0-9]*) claim_count=0 ;; esac
  case "${lease_seconds:-300}" in '' | *[!0-9]*) lease_seconds=300 ;; esac
  if [ -z "$batch_id" ] || [ "$claim_count" -eq 0 ]; then
    silent "kanso-relay claim empty (raced or no pending)" '{}'
    exec 9>&-
    return 0
  fi
  printf '%s %s %s\n' "$$" "$(now_s)" "$batch_id" > "$WORKER_INFO"

  # Filter the claimed batch against seen (entries may have arrived
  # between GET and claim). Only new message IDs are woken.
  new_ids=()
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    is_seen "$id" || new_ids+=("$id")
  done <<< "$(jq -r '.messages[]?.id // empty' "$claim_body" 2>/dev/null || true)"
  if [ "${#new_ids[@]}" -eq 0 ]; then
    log "observation" "{\"kanso_relay_batch_all_duplicates\":\"$batch_id\"}"
    exec 9>&-
    return 0
  fi

  detected_ms="$(now_ms)"
  new_ids_json="$(printf '%s\n' "${new_ids[@]}" | jq -R . | jq -s -c .)"
  entry_ids_json="$(jq -c --argjson new "$new_ids_json" \
    '[.entries[]? | select(.messageId as $m | $new | index($m)) | .id]' \
    "$claim_body" 2>/dev/null || echo '[]')"
  payload="$(jq -nc \
    --arg bid "$batch_id" \
    --argjson entries "$entry_ids_json" \
    --argjson msgs "$new_ids_json" \
    --argjson count "${#new_ids[@]}" \
    --arg detected "$detected_ms" \
    --argjson lease "$lease_seconds" \
    --arg source "$HOOK_SOURCE" \
    '{batch_id: $bid, entry_ids: $entries, message_ids: $msgs, count: $count, detected_at_epoch_ms: $detected, lease_seconds: $lease, source: $source}' \
    2>/dev/null || echo '')"
  if [ -z "$payload" ]; then
    log "observation" "{\"kanso_relay_payload_failed\":\"$batch_id\"}"
    exec 9>&-
    return 0
  fi

  # Record seen BEFORE dispatch_wake. On the real harness the
  # runtime's `wake` prints HATCH_HOOK_RESULT and exits the process
  # at once, so no code after the wake call ever runs there; recording
  # after the call (as before) left seen.txt permanently empty and
  # the local dedup dead. The PoC recorded seen before waking.
  record_seen "${new_ids[@]}"
  log "observation" "{\"kanso_relay_batch\":\"$batch_id\",\"count\":${#new_ids[@]}}"
  if dispatch_wake "$payload"; then
    : # Wake dispatched; seen (recorded above) now means "woken".
  else
    # Wake failed AND dispatch returned (executable WAKE_COMMAND or
    # test-mode failure): the batch was NOT woken, so drop the
    # just-recorded entries — seen must mean "woken", not
    # "attempted", or a stale entry would suppress the retry.
    # This removal cannot run on the real harness path: there `wake`
    # exits the process, so on failure-by-exit no code runs either.
    # That case is covered by the TTL backstop: the seen TTL (240 s)
    # is shorter than the server lease (300 s), so by the time the
    # lease expires and the server re-queues the batch, the seen
    # entry has expired and the batch is woken again. Either way the
    # message is not lost (at-least-once); the server lease, not the
    # removal, is what paces the retry.
    remove_seen "${new_ids[@]}"
    log "observation" "{\"kanso_relay_wake_failed\":\"$batch_id\"}"
  fi
  exec 9>&-
  return 0
}

usage() {
  cat <<'EOF'
Usage: hook.sh [--once|--loop|--help]
  --once   one poll cycle (default)
  --loop   poll forever, HOOK_POLL_INTERVAL_SECONDS (default 10) between cycles
  --help   this message
EOF
}

LOOP=0
case "${1:-}" in
  '' | --once) ;;
  --loop) LOOP=1 ;;
  --help | -h) usage; exit 0 ;;
  *) echo "hook: unknown argument: $1" >&2; usage >&2; exit 2 ;;
esac

if [ "$LOOP" = "1" ]; then
  trap 'exit 0' TERM INT
  while true; do
    run_cycle || true
    sleep "$HOOK_POLL_INTERVAL_SECONDS"
  done
else
  run_cycle
fi
