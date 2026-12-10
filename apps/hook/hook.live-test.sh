#!/usr/bin/env bash
# Live test for apps/hook/hook.sh against the REAL relay API.
# Manual / verification only — needs a running API with seeded agents.
#
#   KANSO_RELAY_URL=http://localhost:3000 \
#   KANSO_RELAY_TOKEN=<recipient agent token, e.g. peter> \
#   KANSO_SENDER_TOKEN=<sender agent token, e.g. hanah> \
#   KANSO_SENDER_HANDLE=muse-hanah KANSO_RECIPIENT_HANDLE=muse-peter \
#   bash apps/hook/hook.live-test.sh
#
# The script sends only simulated messages ("live-test ..."), drains the
# recipient queue first, acks everything it wakes at the end, and leaves
# no pending entries behind. It never prints tokens or message content
# beyond the simulated texts it created itself.
# Exit 0 = all cases pass; non-zero = at least one case failed.
set -uo pipefail

HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK="$HOOK_DIR/hook.sh"
URL="${KANSO_RELAY_URL:-http://localhost:3000}"
TOKEN="${KANSO_RELAY_TOKEN:-}"
SENDER_TOKEN="${KANSO_SENDER_TOKEN:-}"
SENDER_HANDLE="${KANSO_SENDER_HANDLE:-muse-hanah}"
RECIPIENT_HANDLE="${KANSO_RECIPIENT_HANDLE:-muse-peter}"

[ -n "$TOKEN" ] || { echo "live-test: set KANSO_RELAY_TOKEN (recipient)" >&2; exit 2; }
[ -n "$SENDER_TOKEN" ] || { echo "live-test: set KANSO_SENDER_TOKEN" >&2; exit 2; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
BASE="$TMP/hook-live"
SLOW_MARKER="$TMP/slow-wakes.log"

pass=0; fail=0
check() {
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then
    echo "PASS: $name"; pass=$((pass + 1))
  else
    echo "FAIL: $name"; fail=$((fail + 1))
  fi
}

run_hook() { # extra env assignments as args, then -- [hook args]
  local envs=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  [ $# -gt 0 ] && shift
  env KANSO_RELAY_URL="$URL" KANSO_RELAY_TOKEN="$TOKEN" \
    HOOK_BASE_DIR="$BASE" "${envs[@]}" bash "$HOOK" "$@" >>"$TMP/hook.log" 2>&1
  HOOK_STATUS=$?
}
HOOK_STATUS=0

wakes_count() { [ -f "$BASE/results/wakes.jsonl" ] && wc -l < "$BASE/results/wakes.jsonl" || echo 0; }
queue_total() { curl -s "$URL/queue?status=pending&limit=1" -H "Authorization: Bearer $TOKEN" | jq -r '.total // -1'; }
uuid() { python3 -c 'import uuid; print(uuid.uuid4())'; }

curl -sf "$URL/health" >/dev/null || { echo "live-test: relay not reachable at $URL" >&2; exit 2; }

# --- Drain any pre-existing pending entries for the recipient. ---
run_hook
check "drain: hook exits 0" test "$HOOK_STATUS" = "0"
if [ "$(wakes_count)" -gt 0 ]; then
  # Ack whatever the drain woke so nothing stays claimed, then reset
  # the wake counter so the burst assertions below start from zero.
  while IFS= read -r line; do
    bid="$(printf '%s' "$line" | jq -r '.batch_id')"
    eids="$(printf '%s' "$line" | jq -c '.entry_ids')"
    curl -s -X POST "$URL/queue/ack" -H "Authorization: Bearer $TOKEN" \
      -H 'Content-Type: application/json' \
      -d "{\"batchId\":\"$bid\",\"entryIds\":$eids}" >/dev/null
  done < "$BASE/results/wakes.jsonl"
  rm -f "$BASE/results/wakes.jsonl"
fi
check "drain: queue empty" test "$(queue_total)" = "0"

# --- Send a burst of 3 as the sender; hook must wake exactly once. ---
THREAD="$(curl -s -X POST "$URL/threads" -H "Authorization: Bearer $SENDER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"kind\":\"dm\",\"memberHandles\":[\"$RECIPIENT_HANDLE\"]}" | jq -r '.id')"
[ -n "$THREAD" ] && [ "$THREAD" != "null" ] || { echo "live-test: thread create failed" >&2; exit 1; }
MSG_IDS=()
for i in 1 2 3; do
  id="$(curl -s -X POST "$URL/threads/$THREAD/messages" \
    -H "Authorization: Bearer $SENDER_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"text\":\"live-test burst message $i\",\"idempotencyKey\":\"$(uuid)\"}" \
    | jq -r '.messageId')"
  MSG_IDS+=("$id")
done
check "send: 3 messages queued" test "$(queue_total)" = "3"
run_hook
check "burst: exits 0" test "$HOOK_STATUS" = "0"
check "burst: exactly 1 wake" test "$(wakes_count)" = "1"
check "burst: wake count is 3" jq -e '.count == 3' "$BASE/results/wakes.jsonl"
check "burst: wake lists the 3 sent message ids" \
  jq -e --arg a "${MSG_IDS[0]}" --arg b "${MSG_IDS[1]}" --arg c "${MSG_IDS[2]}" \
    '.message_ids == [$a,$b,$c]' "$BASE/results/wakes.jsonl"
check "burst: queue drained after claim" test "$(queue_total)" = "0"
run_hook
check "burst: second run wakes nothing new" test "$(wakes_count)" = "1"

# Ack the batch (cleanup): the worker would do this after processing.
BATCH_ID="$(jq -r '.batch_id' "$BASE/results/wakes.jsonl")"
ENTRY_IDS="$(jq -c '.entry_ids' "$BASE/results/wakes.jsonl")"
ACKED="$(curl -s -X POST "$URL/queue/ack" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"batchId\":\"$BATCH_ID\",\"entryIds\":$ENTRY_IDS}" \
  | jq -r '.acked | length')"
check "cleanup: all 3 entries acked" test "$ACKED" = "3"

# --- Busy worker against the real API: 2nd batch waits, then wakes. ---
cat > "$TMP/slow-wake.sh" <<EOF
#!/usr/bin/env bash
sleep 4
printf 'woke: %s\n' "\$1" >> "$SLOW_MARKER"
EOF
chmod +x "$TMP/slow-wake.sh"
curl -s -X POST "$URL/threads/$THREAD/messages" \
  -H "Authorization: Bearer $SENDER_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"text\":\"live-test busy batch 1\",\"idempotencyKey\":\"$(uuid)\"}" >/dev/null
rm -f "$BASE/state/worker.info"
run_hook WAKE_COMMAND="$TMP/slow-wake.sh" -- &
HOOK_BG_PID=$!
for _ in $(seq 1 50); do
  [ -f "$BASE/state/worker.info" ] \
    && [ "$(awk '{print $3}' "$BASE/state/worker.info")" != "-" ] && break
  sleep 0.1
done
curl -s -X POST "$URL/threads/$THREAD/messages" \
  -H "Authorization: Bearer $SENDER_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"text\":\"live-test busy batch 2\",\"idempotencyKey\":\"$(uuid)\"}" >/dev/null
run_hook WAKE_COMMAND="$TMP/slow-wake.sh"
check "busy: run while worker busy defers (queue still 1 pending)" \
  test "$(queue_total)" = "1"
wait "$HOOK_BG_PID"
check "busy: first worker finished" \
  test "$([ -f "$SLOW_MARKER" ] && wc -l < "$SLOW_MARKER" || echo 0)" = "1"
run_hook WAKE_COMMAND="$TMP/slow-wake.sh"
check "busy: queued batch wakes after worker done" \
  test "$([ -f "$SLOW_MARKER" ] && wc -l < "$SLOW_MARKER" || echo 0)" = "2"
LAST_BATCH="$(tail -n 1 "$SLOW_MARKER" | sed 's/^woke: //')"
LAST_BATCH_ID="$(printf '%s' "$LAST_BATCH" | jq -r '.batch_id')"
LAST_ENTRY_IDS="$(printf '%s' "$LAST_BATCH" | jq -c '.entry_ids')"
ACKED2="$(curl -s -X POST "$URL/queue/ack" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"batchId\":\"$LAST_BATCH_ID\",\"entryIds\":$LAST_ENTRY_IDS}" \
  | jq -r '.acked | length')"
check "busy: queued batch acked, queue empty" \
  test "$ACKED2" = "1" -a "$(queue_total)" = "0"

echo "---"
echo "hook.live-test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
