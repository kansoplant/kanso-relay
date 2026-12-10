#!/usr/bin/env bash
# Test for apps/hook/hook.sh — real REST transport against a local stub
# relay (apps/hook/test/stub-relay.py), no Hatch runtime, no AI worker,
# no real relay. Run:  bash apps/hook/hook.test.sh
# Exit 0 = all cases pass; non-zero = at least one case failed.
set -uo pipefail

HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK="$HOOK_DIR/hook.sh"
STUB="$HOOK_DIR/test/stub-relay.py"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"; kill $STUB_PID $STUB401_PID $STUB_REDELIVER_PID $STUB_F_PID 2>/dev/null || true' EXIT
STUB_PID=""; STUB401_PID=""; STUB_REDELIVER_PID=""; STUB_F_PID=""

pass=0
fail=0
check() { # check <name> <condition-command...>
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then
    echo "PASS: $name"; pass=$((pass + 1))
  else
    echo "FAIL: $name"; fail=$((fail + 1))
  fi
}

free_port() {
  python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'
}

wait_for_stub() { # wait_for_stub <port>
  local port="$1" i
  for i in $(seq 1 50); do
    curl -sf "http://127.0.0.1:$port/__control__/state" >/dev/null 2>&1 && return 0
    sleep 0.1
  done
  return 1
}

state_field() { # state_field <state-file> <jq-expr> (retries on torn read)
  local file="$1" expr="$2" i out
  for i in $(seq 1 20); do
    out="$(jq -r "$expr" "$file" 2>/dev/null)" && { printf '%s' "$out"; return 0; }
    sleep 0.1
  done
  return 1
}

enqueue() { # enqueue <port> <message-id>
  curl -sf -X POST "http://127.0.0.1:$1/__control__/enqueue" \
    -H 'Content-Type: application/json' \
    -d "{\"messageId\": \"$2\"}" >/dev/null
}

wakes_count() { # wakes_count <base-dir>
  [ -f "$1/results/wakes.jsonl" ] && wc -l < "$1/results/wakes.jsonl" || echo 0
}

run_hook() { # run_hook <base-dir> <extra env assignments...> -- [hook args]
  local base="$1"; shift
  local envs=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  [ $# -gt 0 ] && shift
  env KANSO_RELAY_URL="$RELAY_URL" KANSO_RELAY_TOKEN="$TOKEN" \
    HOOK_BASE_DIR="$base" "${envs[@]}" bash "$HOOK" "$@" \
    >>"$base.log" 2>&1
  HOOK_STATUS=$?
}
HOOK_STATUS=0

TOKEN="kr_testtoken00000000000000000000000000000000000000000000000000000000"

# --- Stub A: normal claim (claimed entries leave pending). ---
PORT_A="$(free_port)"
RELAY_URL="http://127.0.0.1:$PORT_A"
python3 "$STUB" --port "$PORT_A" --state-file "$TMP/stub-a.json" \
  --expected-token "$TOKEN" >>"$TMP/stub-a.log" 2>&1 &
STUB_PID=$!
wait_for_stub "$PORT_A" || { echo "FAIL: stub A did not start"; exit 1; }
BASE_A="$TMP/hook-a"

# Case 1: empty queue -> silent, no wake, GET once, no claim.
run_hook "$BASE_A"
check "empty: exits 0" test "$HOOK_STATUS" = "0"
check "empty: no wakes file" test '!' -e "$BASE_A/results/wakes.jsonl"
check "empty: stub saw 1 GET, 0 claims" \
  test "$(state_field "$TMP/stub-a.json" '.gets')" = "1" -a \
       "$(state_field "$TMP/stub-a.json" '.claims')" = "0"

# Case 2: burst of 3 -> exactly 1 wake, batch of 3, claim once.
enqueue "$PORT_A" msg-a1; enqueue "$PORT_A" msg-a2; enqueue "$PORT_A" msg-a3
run_hook "$BASE_A"
check "burst: exactly 1 wake" test "$(wakes_count "$BASE_A")" = "1"
check "burst: wake count is 3" \
  jq -e '.count == 3' "$BASE_A/results/wakes.jsonl"
check "burst: wake lists all 3 message ids" \
  jq -e '.message_ids == ["msg-a1","msg-a2","msg-a3"]' "$BASE_A/results/wakes.jsonl"
check "burst: wake carries entry ids for ack" \
  jq -e '.entry_ids | length == 3' "$BASE_A/results/wakes.jsonl"
check "burst: claim called once, queue drained" \
  test "$(state_field "$TMP/stub-a.json" '.claims')" = "1" -a \
       "$(state_field "$TMP/stub-a.json" '.pending | length')" = "0"
check "burst: seen holds 3 timestamped ids" \
  test "$(wc -l < "$BASE_A/state/seen.txt")" = "3"
check "burst: no message content in wake payload" \
  test "$(grep -c 'stub-secret-content' "$BASE_A/results/wakes.jsonl" || true)" = "0"
check "burst: token never appears in hook output" \
  test "$(grep -c "$TOKEN" "$BASE_A.log" || true)" = "0"

# Case 3: empty again -> no new wake.
run_hook "$BASE_A"
check "empty again: still 1 wake" test "$(wakes_count "$BASE_A")" = "1"

# Case 4: dry run consumes nothing.
enqueue "$PORT_A" msg-a4
HATCH_HOOK_DRY_RUN=1 run_hook "$BASE_A" HATCH_HOOK_DRY_RUN=1
check "dry-run: no new wake" test "$(wakes_count "$BASE_A")" = "1"
check "dry-run: no new claim, entry still pending" \
  test "$(state_field "$TMP/stub-a.json" '.claims')" = "1" -a \
       "$(state_field "$TMP/stub-a.json" '.pending | length')" = "1"
run_hook "$BASE_A"
check "dry-run: next real run wakes the entry" test "$(wakes_count "$BASE_A")" = "2"

# Case 5: relay unreachable -> exit 0, no wake, no crash.
env KANSO_RELAY_URL="http://127.0.0.1:9" KANSO_RELAY_TOKEN="$TOKEN" \
  HOOK_BASE_DIR="$BASE_A" bash "$HOOK" >>"$BASE_A.log" 2>&1
check "unreachable: exits 0" test "$?" = "0"
check "unreachable: no new wake" test "$(wakes_count "$BASE_A")" = "2"

# Case 6: token from file works.
printf '%s' "$TOKEN" > "$TMP/token-file"
env KANSO_RELAY_URL="$RELAY_URL" KANSO_RELAY_TOKEN_FILE="$TMP/token-file" \
  HOOK_BASE_DIR="$BASE_A" bash "$HOOK" >>"$BASE_A.log" 2>&1
check "token-file: run ok on empty queue" test "$(wakes_count "$BASE_A")" = "2"

# --- Stub B: wrong expected token -> 401, no wake, exit 0. ---
PORT_B="$(free_port)"
python3 "$STUB" --port "$PORT_B" --state-file "$TMP/stub-b.json" \
  --expected-token "kr_some_other_token" >>"$TMP/stub-b.log" 2>&1 &
STUB401_PID=$!
wait_for_stub "$PORT_B" || { echo "FAIL: stub B did not start"; exit 1; }
enqueue "$PORT_B" msg-b1
BASE_B="$TMP/hook-b"
env KANSO_RELAY_URL="http://127.0.0.1:$PORT_B" KANSO_RELAY_TOKEN="$TOKEN" \
  HOOK_BASE_DIR="$BASE_B" bash "$HOOK" >>"$BASE_B.log" 2>&1
check "401: exits 0" test "$?" = "0"
check "401: no wake" test "$(wakes_count "$BASE_B")" = "0"
check "401: stub recorded 0 claims" \
  test "$(state_field "$TMP/stub-b.json" '.claims')" = "0"

# --- Stub C: redeliver mode -> local seen suppresses the 2nd wake,
#     and a seen entry older than the TTL is woken again (retry). ---
PORT_C="$(free_port)"
python3 "$STUB" --port "$PORT_C" --state-file "$TMP/stub-c.json" \
  --expected-token "$TOKEN" --redeliver >>"$TMP/stub-c.log" 2>&1 &
STUB_REDELIVER_PID=$!
wait_for_stub "$PORT_C" || { echo "FAIL: stub C did not start"; exit 1; }
BASE_C="$TMP/hook-c"
RELAY_URL_C="http://127.0.0.1:$PORT_C"
enqueue "$PORT_C" msg-c1
env KANSO_RELAY_URL="$RELAY_URL_C" KANSO_RELAY_TOKEN="$TOKEN" \
  HOOK_BASE_DIR="$BASE_C" bash "$HOOK" >>"$BASE_C.log" 2>&1
check "redeliver: first run wakes once" test "$(wakes_count "$BASE_C")" = "1"
env KANSO_RELAY_URL="$RELAY_URL_C" KANSO_RELAY_TOKEN="$TOKEN" \
  HOOK_BASE_DIR="$BASE_C" bash "$HOOK" >>"$BASE_C.log" 2>&1
check "redeliver: second run suppressed (still 1 wake)" \
  test "$(wakes_count "$BASE_C")" = "1"
check "redeliver: suppressed before claim (claims still 1)" \
  test "$(state_field "$TMP/stub-c.json" '.claims')" = "1"
# Backdate the seen entry past the TTL (default 240 s) -> retry is woken.
awk -v old="$(( $(date +%s) - 1000 ))" '{$1=old; print}' \
  "$BASE_C/state/seen.txt" > "$BASE_C/state/seen.txt.tmp" \
  && mv "$BASE_C/state/seen.txt.tmp" "$BASE_C/state/seen.txt"
env KANSO_RELAY_URL="$RELAY_URL_C" KANSO_RELAY_TOKEN="$TOKEN" \
  HOOK_BASE_DIR="$BASE_C" bash "$HOOK" >>"$BASE_C.log" 2>&1
check "redeliver: expired seen entry is woken again (2 wakes)" \
  test "$(wakes_count "$BASE_C")" = "2"

# --- Suite D: busy worker serialisation (stub A, slow WAKE_COMMAND). ---
BASE_D="$TMP/hook-d"
SLOW_MARKER="$TMP/slow-wakes.log"
cat > "$TMP/slow-wake.sh" <<EOF
#!/usr/bin/env bash
sleep 4
printf 'woke: %s\n' "\$1" >> "$SLOW_MARKER"
EOF
chmod +x "$TMP/slow-wake.sh"
enqueue "$PORT_A" msg-d1
env KANSO_RELAY_URL="$RELAY_URL" KANSO_RELAY_TOKEN="$TOKEN" \
  HOOK_BASE_DIR="$BASE_D" WAKE_COMMAND="$TMP/slow-wake.sh" \
  bash "$HOOK" >>"$BASE_D.log" 2>&1 &
HOOK_D_PID=$!
# Wait until the first hook holds the worker lock with a claimed batch.
for _ in $(seq 1 50); do
  [ -f "$BASE_D/state/worker.info" ] \
    && [ "$(awk '{print $3}' "$BASE_D/state/worker.info")" != "-" ] && break
  sleep 0.1
done
check "busy: first hook claimed a batch and holds the lock" \
  test "$(awk '{print $3}' "$BASE_D/state/worker.info")" != "-"
enqueue "$PORT_A" msg-d2
run_hook "$BASE_D" WAKE_COMMAND="$TMP/slow-wake.sh"
check "busy: second run defers (no new claim)" \
  test "$(state_field "$TMP/stub-a.json" '.claims')" = "3"
check "busy: second run wakes nothing new" \
  test "$([ -f "$SLOW_MARKER" ] && wc -l < "$SLOW_MARKER" || echo 0)" = "0"
wait "$HOOK_D_PID"
check "busy: first worker finished and logged its wake" \
  test "$(wc -l < "$SLOW_MARKER")" = "1"
run_hook "$BASE_D" WAKE_COMMAND="$TMP/slow-wake.sh"
check "busy: next run after worker done wakes the queued batch" \
  test "$(wc -l < "$SLOW_MARKER")" = "2"
check "busy: second wake is only msg-d2" \
  jq -e '.message_ids == ["msg-d2"]' < <(tail -n 1 "$SLOW_MARKER" | sed 's/^woke: //')
check "busy: claims total is now 4 (one per batch)" \
  test "$(state_field "$TMP/stub-a.json" '.claims')" = "4"

# --- Suite E: config errors exit 2; loop mode smoke test. ---
BASE_E="$TMP/hook-e"
env -u KANSO_RELAY_TOKEN -u KANSO_RELAY_TOKEN_FILE \
  KANSO_RELAY_URL="$RELAY_URL" HOOK_BASE_DIR="$BASE_E" \
  bash "$HOOK" >>"$BASE_E.log" 2>&1
check "config: missing token exits 2" test "$?" = "2"
env KANSO_RELAY_URL="$RELAY_URL" KANSO_RELAY_TOKEN="$TOKEN" \
  HOOK_BASE_DIR="$BASE_E" WAKE_COMMAND="/nonexistent/wake" \
  bash "$HOOK" >>"$BASE_E.log" 2>&1
check "config: non-executable WAKE_COMMAND exits 2" test "$?" = "2"
env KANSO_RELAY_URL="$RELAY_URL" KANSO_RELAY_TOKEN="$TOKEN" \
  HOOK_BASE_DIR="$BASE_E" bash "$HOOK" --bogus >>"$BASE_E.log" 2>&1
check "config: unknown argument exits 2" test "$?" = "2"
env KANSO_RELAY_URL="$RELAY_URL" KANSO_RELAY_TOKEN_FILE="$TMP/no-such-file" \
  HOOK_BASE_DIR="$BASE_E" bash "$HOOK" >>"$BASE_E.log" 2>&1
check "config: missing token file exits 2" test "$?" = "2"

# Loop mode: 1 pending entry -> exactly 1 wake over ~3.5 s of polling.
enqueue "$PORT_A" msg-e1
timeout 4 env KANSO_RELAY_URL="$RELAY_URL" KANSO_RELAY_TOKEN="$TOKEN" \
  HOOK_BASE_DIR="$BASE_E" HOOK_POLL_INTERVAL_SECONDS=1 \
  bash "$HOOK" --loop >>"$BASE_E.log" 2>&1 || true
check "loop: exactly 1 wake for 1 entry" test "$(wakes_count "$BASE_E")" = "1"

# --- Suite F: seen recorded BEFORE wake; failed dispatch leaves no
#     stale seen behind (WAKE-REUSE-2026-12-08, Worker A). ---
# Redeliver stub: claimed entries stay pending, so a retry after a
# failed wake is observable. (The real server re-queues the batch
# after the 300 s lease expires; the stub models that by never
# removing pending entries.)
PORT_F="$(free_port)"
python3 "$STUB" --port "$PORT_F" --state-file "$TMP/stub-f.json" \
  --expected-token "$TOKEN" --redeliver >>"$TMP/stub-f.log" 2>&1 &
STUB_F_PID=$!
wait_for_stub "$PORT_F" || { echo "FAIL: stub F did not start"; exit 1; }
BASE_F="$TMP/hook-f"
RELAY_URL_F="http://127.0.0.1:$PORT_F"
RELAY_URL="$RELAY_URL_F"

# F0 (test mode): a wake is written AND seen holds the id.
enqueue "$PORT_F" msg-f0
run_hook "$BASE_F"
check "seen-before-wake: test mode writes 1 wake" test "$(wakes_count "$BASE_F")" = "1"
check "seen-before-wake: test mode seen holds msg-f0" \
  grep -q ' msg-f0$' "$BASE_F/state/seen.txt"

# F1 (ordering): a WAKE_COMMAND that inspects seen.txt at wake time
# must already find the ids there — proving record_seen runs BEFORE
# dispatch_wake, as the real harness requires (its `wake` exits the
# process at once, so code after the call never runs).
ORDER_MARKER="$TMP/order-marker.log"
ORDER_WAKES="$TMP/order-wakes.jsonl"
cat > "$TMP/order-wake.sh" <<'EOS'
#!/usr/bin/env bash
payload="$1"
for id in $(printf '%s' "$payload" | jq -r '.message_ids[]'); do
  if grep -q " $id\$" "$HOOK_BASE_DIR/state/seen.txt" 2>/dev/null; then
    printf 'seen:%s\n' "$id" >> "$ORDER_MARKER"
  else
    printf 'missing:%s\n' "$id" >> "$ORDER_MARKER"
  fi
done
printf '%s\n' "$payload" >> "$ORDER_WAKES"
EOS
chmod +x "$TMP/order-wake.sh"
enqueue "$PORT_F" msg-f1
run_hook "$BASE_F" WAKE_COMMAND="$TMP/order-wake.sh" \
  ORDER_MARKER="$ORDER_MARKER" ORDER_WAKES="$ORDER_WAKES"
check "seen-before-wake: wake script found msg-f1 already in seen" \
  grep -q '^seen:msg-f1$' "$ORDER_MARKER"
check "seen-before-wake: no id was missing from seen at wake time" \
  test "$(grep -c '^missing:' "$ORDER_MARKER" || true)" = "0"
check "seen-before-wake: ordering wake logged the payload" \
  test "$(wc -l < "$ORDER_WAKES")" = "1"

# F2 (failed dispatch): a WAKE_COMMAND that exits 1 must leave no
# stale seen entry, and the batch must be woken on the next run.
FAIL_WAKES="$TMP/fail-wakes.log"
cat > "$TMP/fail-wake.sh" <<'EOS'
#!/usr/bin/env bash
printf 'failed-wake: %s\n' "$1" >> "$FAIL_WAKES"
exit 1
EOS
chmod +x "$TMP/fail-wake.sh"
enqueue "$PORT_F" msg-f2
run_hook "$BASE_F" WAKE_COMMAND="$TMP/fail-wake.sh" FAIL_WAKES="$FAIL_WAKES"
check "wake-failed: exits 0 (transient failure, not a crash)" \
  test "$HOOK_STATUS" = "0"
check "wake-failed: failing wake was invoked once" \
  test "$(wc -l < "$FAIL_WAKES")" = "1"
check "wake-failed: no stale seen left for msg-f2" \
  test "$(grep -c ' msg-f2$' "$BASE_F/state/seen.txt" || true)" = "0"
check "wake-failed: test-mode wakes unchanged (still 1)" \
  test "$(wakes_count "$BASE_F")" = "1"
run_hook "$BASE_F" WAKE_COMMAND="$TMP/order-wake.sh" \
  ORDER_MARKER="$ORDER_MARKER" ORDER_WAKES="$ORDER_WAKES"
check "wake-failed: retry after failure wakes msg-f2" \
  test "$(wc -l < "$ORDER_WAKES")" = "2"
check "wake-failed: retry wake lists only msg-f2" \
  jq -e '.message_ids == ["msg-f2"]' < <(tail -n 1 "$ORDER_WAKES")
check "wake-failed: seen holds msg-f2 after successful retry" \
  grep -q ' msg-f2$' "$BASE_F/state/seen.txt"

# F3 (TTL backstop): a seen entry left behind — as on the real harness,
# where `wake` exits the process before any removal could run — must
# not block the retry once it is older than the TTL (240 s < 300 s
# lease, so the server re-queues only after the entry has expired).
enqueue "$PORT_F" msg-f3
printf '%s msg-f3\n' "$(( $(date +%s) - 1000 ))" >> "$BASE_F/state/seen.txt"
run_hook "$BASE_F"
check "ttl-backstop: stale seen entry does not block retry (wakes 2)" \
  test "$(wakes_count "$BASE_F")" = "2"
check "ttl-backstop: retry wake lists only msg-f3" \
  jq -e '.message_ids == ["msg-f3"]' < <(tail -n 1 "$BASE_F/results/wakes.jsonl")

echo "---"
echo "hook.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
