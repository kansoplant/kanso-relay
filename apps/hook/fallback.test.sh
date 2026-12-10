#!/usr/bin/env bash
# Test for the KANSO Relay fallback hook (FR-W6, ADR-0016) — hook.sh in
# fallback mode (HOOK_FALLBACK_MODE=1) against a local stub relay
# (apps/hook/test/stub-relay.py), no Hatch runtime, no AI worker, no
# real relay. Run:  bash apps/hook/fallback.test.sh
# Exit 0 = all cases pass; non-zero = at least one case failed.
#
# What is verified here (Owner priorities, in order):
#   (1) no quota burn when the inbox is empty or fresh — the fallback
#       claims/wakes NOTHING while the primary hook is keeping up
#       (fresh pending entries are the primary's, not the fallback's);
#   (2) no loops — a claimed batch is never re-woken while its lease
#       lives, a requeue inside the seen window is suppressed, and
#       retries after lease expiry stop at the server's 5-attempt
#       dead-letter bound (exactly 5 fallback wakes for one message,
#       then silence);
#   (3) no duplicate processing — one claim per batch, the fallback
#       never wakes a batch the primary already claimed, and the
#       payload carries source=fallback so fallback wakes are
#       distinguishable from primary wakes (source=hook).
set -uo pipefail

HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK="$HOOK_DIR/hook.sh"
WRAPPER="$HOOK_DIR/kanso-relay-fallback-hook.sh"
STUB="$HOOK_DIR/test/stub-relay.py"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"; kill $STUB_A_PID $STUB_B_PID $STUB_C_PID $STUB_D_PID 2>/dev/null || true' EXIT
STUB_A_PID=""; STUB_B_PID=""; STUB_C_PID=""; STUB_D_PID=""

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

iso_now() { date -u +%Y-%m-%dT%H:%M:%S.000Z; }
iso_ago() { # iso_ago <seconds>
  date -u -d "$1 seconds ago" +%Y-%m-%dT%H:%M:%S.000Z
}

enqueue_at() { # enqueue_at <port> <message-id> <createdAt-iso>
  curl -sf -X POST "http://127.0.0.1:$1/__control__/enqueue" \
    -H 'Content-Type: application/json' \
    -d "{\"messageId\": \"$2\", \"createdAt\": \"$3\"}" >/dev/null
}

requeue() { # requeue <port> — lease-expiry model (stub control endpoint)
  curl -sf -X POST "http://127.0.0.1:$1/__control__/requeue" >/dev/null
}

backdate_seen() { # backdate_seen <base-dir> — age seen entries past the TTL
  awk -v old="$(( $(date +%s) - 1000 ))" '{$1=old; print}' \
    "$1/state/seen.txt" > "$1/state/seen.txt.tmp" \
    && mv "$1/state/seen.txt.tmp" "$1/state/seen.txt"
}

wakes_count() { # wakes_count <base-dir>
  [ -f "$1/results/wakes.jsonl" ] && wc -l < "$1/results/wakes.jsonl" || echo 0
}

run_hook() { # run_hook <base-dir> <extra env assignments...> -- [hook args]
  local base="$1"; shift
  local envs=()
  while [ $# -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  [ $# -gt 0 ] && shift
  env KANSO_RELAY_URL="$RELAY_URL" KANSO_RELAY_TOKEN="<redacted>" \
    HOOK_BASE_DIR="$base" "${envs[@]}" bash "$HOOK" "$@" \
    >>"$base.log" 2>&1
  HOOK_STATUS=$?
}
HOOK_STATUS=0

run_fb() { # run_fb <base-dir> [extra env assignments...]
  local base="$1"; shift
  run_hook "$base" HOOK_FALLBACK_MODE=1 HOOK_STALE_AFTER_SECONDS=60 "$@" --
}

TOKEN="<redacted>"

# --- Stub A: staleness gate. ---
PORT_A="$(free_port)"
RELAY_URL="http://127.0.0.1:$PORT_A"
python3 "$STUB" --port "$PORT_A" --state-file "$TMP/stub-a.json" \
  --expected-token "$TOKEN" >>"$TMP/stub-a.log" 2>&1 &
STUB_A_PID=$!
wait_for_stub "$PORT_A" || { echo "FAIL: stub A did not start"; exit 1; }
BASE_A="$TMP/fb-a"

# A1: empty queue -> silent, no wake, GET once, no claim.
run_fb "$BASE_A"
check "gate empty: exits 0" test "$HOOK_STATUS" = "0"
check "gate empty: no wakes file" test '!' -e "$BASE_A/results/wakes.jsonl"
check "gate empty: stub saw 1 GET, 0 claims" \
  test "$(state_field "$TMP/stub-a.json" '.gets')" = "1" -a \
       "$(state_field "$TMP/stub-a.json" '.claims')" = "0"

# A2: FRESH pending (just arrived) -> silent, no wake, no claim. The
# primary hook owns fresh work; the fallback must not steal it (this
# is the quota rule: no worker turn spent while the primary is
# keeping up).
enqueue_at "$PORT_A" msg-f1 "$(iso_now)"
run_fb "$BASE_A"
check "gate fresh: exits 0" test "$HOOK_STATUS" = "0"
check "gate fresh: no wake" test "$(wakes_count "$BASE_A")" = "0"
check "gate fresh: no claim, entry still pending" \
  test "$(state_field "$TMP/stub-a.json" '.claims')" = "0" -a \
       "$(state_field "$TMP/stub-a.json" '.pending | length')" = "1"
check "gate fresh: log says primary owns it" \
  grep -q 'fallback: queue fresh.*primary owns it' "$BASE_A.log"

# A3: STALE pending (primary missed >= 6 polls) -> exactly 1 wake.
# The fresh entry rides along in the same batch (claim takes ALL
# pending as one batch); oldest first.
enqueue_at "$PORT_A" msg-s1 "$(iso_ago 3600)"
run_fb "$BASE_A"
check "gate stale: exactly 1 wake" test "$(wakes_count "$BASE_A")" = "1"
check "gate stale: wake count is 2 (stale + fresh ride along)" \
  jq -e '.count == 2' "$BASE_A/results/wakes.jsonl"
check "gate stale: wake lists oldest first" \
  jq -e '.message_ids == ["msg-s1","msg-f1"]' "$BASE_A/results/wakes.jsonl"
check "gate stale: wake carries source=fallback" \
  jq -e '.source == "fallback"' "$BASE_A/results/wakes.jsonl"
check "gate stale: claim called once, queue drained" \
  test "$(state_field "$TMP/stub-a.json" '.claims')" = "1" -a \
       "$(state_field "$TMP/stub-a.json" '.pending | length')" = "0"
check "gate stale: seen holds both ids" \
  test "$(wc -l < "$BASE_A/state/seen.txt")" = "2"

# A4: repeat run -> no new wake (queue empty).
run_fb "$BASE_A"
check "gate repeat: still 1 wake" test "$(wakes_count "$BASE_A")" = "1"

# A5: unparseable createdAt -> fail-safe toward delivery (stale).
enqueue_at "$PORT_A" msg-bad "not-a-date"
run_fb "$BASE_A"
check "gate unparseable-createdAt: wakes (fail-stale)" \
  test "$(wakes_count "$BASE_A")" = "2"
check "gate unparseable-createdAt: wake lists msg-bad" \
  jq -e '.message_ids == ["msg-bad"]' < <(tail -n 1 "$BASE_A/results/wakes.jsonl")

# A6: dry run in fallback mode claims/wakes nothing.
enqueue_at "$PORT_A" msg-dry "$(iso_ago 3600)"
run_fb "$BASE_A" HATCH_HOOK_DRY_RUN=1
check "gate dry-run: no new wake" test "$(wakes_count "$BASE_A")" = "2"
check "gate dry-run: no new claim, entry still pending" \
  test "$(state_field "$TMP/stub-a.json" '.claims')" = "2" -a \
       "$(state_field "$TMP/stub-a.json" '.pending | length')" = "1"
run_fb "$BASE_A"
check "gate dry-run: next real run wakes the entry" \
  test "$(wakes_count "$BASE_A")" = "3"

# --- Stub B: primary + fallback share one state dir (the deployed
# shape). The fallback never wakes a batch the primary already
# claimed, and stays silent while the primary is healthy. ---
PORT_B="$(free_port)"
python3 "$STUB" --port "$PORT_B" --state-file "$TMP/stub-b.json" \
  --expected-token "$TOKEN" >>"$TMP/stub-b.log" 2>&1 &
STUB_B_PID=$!
wait_for_stub "$PORT_B" || { echo "FAIL: stub B did not start"; exit 1; }
RELAY_URL="http://127.0.0.1:$PORT_B"
BASE_B="$TMP/fb-b"

# B1: primary claims a stale batch first.
enqueue_at "$PORT_B" msg-b1 "$(iso_ago 3600)"
run_hook "$BASE_B"
check "shared: primary wakes the stale batch" test "$(wakes_count "$BASE_B")" = "1"
check "shared: primary wake carries source=hook" \
  jq -e '.source == "hook"' "$BASE_B/results/wakes.jsonl"
# B2: fallback right after the primary -> nothing left to wake.
run_fb "$BASE_B"
check "shared: fallback after primary wakes nothing new" \
  test "$(wakes_count "$BASE_B")" = "1"
check "shared: fallback after primary claims nothing new" \
  test "$(state_field "$TMP/stub-b.json" '.claims')" = "1"
# B3: fresh entry -> primary wakes it; fallback stays silent.
enqueue_at "$PORT_B" msg-b2 "$(iso_now)"
run_hook "$BASE_B"
check "shared: primary wakes the fresh batch" test "$(wakes_count "$BASE_B")" = "2"
run_fb "$BASE_B"
check "shared: fallback silent while primary healthy" \
  test "$(wakes_count "$BASE_B")" = "2"
# B4: primary "down" (simply not run) -> fallback covers the batch.
enqueue_at "$PORT_B" msg-b3 "$(iso_ago 3600)"
run_fb "$BASE_B"
check "shared: fallback covers primary-down batch" \
  test "$(wakes_count "$BASE_B")" = "3"
check "shared: fallback wake is source=fallback" \
  jq -e '.source == "fallback"' < <(tail -n 1 "$BASE_B/results/wakes.jsonl")
run_hook "$BASE_B"
check "shared: primary after fallback wakes nothing new" \
  test "$(wakes_count "$BASE_B")" = "3"

# --- Stub C: retry bound — no loop. A batch whose worker never acks
# is requeued after its lease expires; the fallback re-wakes it only
# once the seen TTL has passed, and stops entirely at the server's
# 5-attempt dead-letter bound. ---
PORT_C="$(free_port)"
python3 "$STUB" --port "$PORT_C" --state-file "$TMP/stub-c.json" \
  --expected-token "$TOKEN" >>"$TMP/stub-c.log" 2>&1 &
STUB_C_PID=$!
wait_for_stub "$PORT_C" || { echo "FAIL: stub C did not start"; exit 1; }
RELAY_URL="http://127.0.0.1:$PORT_C"
BASE_C="$TMP/fb-c"

# C1: stale entry -> fallback wakes once (claim 1, attemptCount 1).
enqueue_at "$PORT_C" msg-c1 "$(iso_ago 3600)"
run_fb "$BASE_C"
check "retry: first fallback wake" test "$(wakes_count "$BASE_C")" = "1"
check "retry: first claim is attempt 1" \
  test "$(state_field "$TMP/stub-c.json" '.claimed[0].attemptCount')" = "1"
# C2: run again while the batch is claimed (lease alive) -> silent.
run_fb "$BASE_C"
check "retry: no re-wake while lease alive" test "$(wakes_count "$BASE_C")" = "1"
# C3: lease expires (requeue) but seen is still fresh -> suppressed.
# (Production timing: lease 300 s > seen TTL 240 s, so this window
# only exists when the requeue is simulated early; the suppression
# itself is what keeps a re-delivery from double-waking.)
requeue "$PORT_C"
run_fb "$BASE_C"
check "retry: requeue inside seen window suppressed" \
  test "$(wakes_count "$BASE_C")" = "1"
check "retry: suppressed before claim (claims still 1)" \
  test "$(state_field "$TMP/stub-c.json" '.claims')" = "1"
# C4: seen expired (backdated past the TTL — models the 300 s lease
# having passed) -> retry is woken (attempt 2).
backdate_seen "$BASE_C"
run_fb "$BASE_C"
check "retry: retry after seen TTL woken (2 wakes)" \
  test "$(wakes_count "$BASE_C")" = "2"
check "retry: retry wake lists only msg-c1" \
  jq -e '.message_ids == ["msg-c1"]' < <(tail -n 1 "$BASE_C/results/wakes.jsonl")
# C5: repeat requeue + TTL expiry until the server dead-letters.
# Claims 3, 4, 5 -> wakes 3, 4, 5; the 5th requeue dead-letters.
for n in 3 4 5; do
  requeue "$PORT_C"
  backdate_seen "$BASE_C"
  run_fb "$BASE_C"
  check "retry: attempt $n woken ($n wakes)" test "$(wakes_count "$BASE_C")" = "$n"
done
requeue "$PORT_C"
check "retry: 5th requeue dead-letters (pending 0, dead-letter 1)" \
  test "$(state_field "$TMP/stub-c.json" '.pending | length')" = "0" -a \
       "$(state_field "$TMP/stub-c.json" '.dead_letter | length')" = "1"
run_fb "$BASE_C"
check "retry: fallback silent after dead-letter (still 5 wakes)" \
  test "$(wakes_count "$BASE_C")" = "5"
check "retry: no further claims after dead-letter" \
  test "$(state_field "$TMP/stub-c.json" '.claims')" = "5"

# --- Suite D: the fallback wrapper forces fallback mode and talks to
# a runtime with the real harness contract (wake/silent print one
# HATCH_HOOK_RESULT line and exit at once). ---
PORT_D="$(free_port)"
python3 "$STUB" --port "$PORT_D" --state-file "$TMP/stub-d.json" \
  --expected-token "$TOKEN" >>"$TMP/stub-d.log" 2>&1 &
STUB_D_PID=$!
wait_for_stub "$PORT_D" || { echo "FAIL: stub D did not start"; exit 1; }
RELAY_URL_D="http://127.0.0.1:$PORT_D"
BASE_D="$TMP/fb-d"
FB_RUNTIME_LOG="$TMP/fb-runtime.log"
cat > "$TMP/fb-runtime.sh" <<'EOS'
#!/usr/bin/env bash
# Test-only runtime mimicking the real harness runtime's observable
# contract (ADR-0014): wake()/silent() print one HATCH_HOOK_RESULT
# line and exit the hook process at once; nothing after the call runs.
wake() { # $1 = reason, $2 = payload JSON
  printf 'HATCH_HOOK_RESULT:{"decision":"wake","reason":"%s","payload":%s}\n' "$1" "$2" >> "$FB_RUNTIME_LOG"
  exit 0
}
silent() { # $1 = reason
  printf 'HATCH_HOOK_RESULT:{"decision":"silent","reason":"%s"}\n' "$1" >> "$FB_RUNTIME_LOG"
  exit 0
}
log() { printf '[fb-runtime] %s %s\n' "$1" "$2" >&2; }
EOS
chmod +x "$TMP/fb-runtime.sh"

run_wrapper() { # run_wrapper <base-dir> [extra env...]
  env KANSO_RELAY_URL="$RELAY_URL_D" KANSO_RELAY_TOKEN_FILE="$TMP/token-file" \
    HOOK_BASE_DIR="$1" KANSO_RELAY_FALLBACK_HOOK_SH="$HOOK" \
    HATCH_HOOK_RUNTIME="$TMP/fb-runtime.sh" FB_RUNTIME_LOG="$FB_RUNTIME_LOG" \
    "${@:2}" bash "$WRAPPER" >>"$1.wrapper.log" 2>&1
  HOOK_STATUS=$?
}
printf '%s' "$TOKEN" > "$TMP/token-file"

# D1: fresh entry + wrapper -> SILENT (proves the wrapper forces
# fallback mode: without it the plain hook would claim + wake).
enqueue_at "$PORT_D" msg-w1 "$(iso_now)"
run_wrapper "$BASE_D"
check "wrapper fresh: exits 0" test "$HOOK_STATUS" = "0"
check "wrapper fresh: runtime got a silent decision" \
  grep -q '"decision":"silent"' "$FB_RUNTIME_LOG"
check "wrapper fresh: no wake decision" \
  test "$(grep -c '"decision":"wake"' "$FB_RUNTIME_LOG" || true)" = "0"
check "wrapper fresh: no claim" \
  test "$(state_field "$TMP/stub-d.json" '.claims')" = "0"
# D2: stale entry + wrapper -> WAKE with source=fallback in the payload.
enqueue_at "$PORT_D" msg-w2 "$(iso_ago 3600)"
run_wrapper "$BASE_D"
check "wrapper stale: exits 0" test "$HOOK_STATUS" = "0"
check "wrapper stale: runtime got exactly 1 wake decision" \
  test "$(grep -c '"decision":"wake"' "$FB_RUNTIME_LOG" || true)" = "1"
check "wrapper stale: wake payload carries source=fallback" \
  jq -e '.payload.source == "fallback"' < <(grep '"decision":"wake"' "$FB_RUNTIME_LOG" | sed 's/^HATCH_HOOK_RESULT://')
check "wrapper stale: wake payload lists msg-w2 (and the fresh ride-along)" \
  jq -e '.payload.message_ids == ["msg-w2","msg-w1"]' < <(grep '"decision":"wake"' "$FB_RUNTIME_LOG" | sed 's/^HATCH_HOOK_RESULT://')
check "wrapper stale: claim called once" \
  test "$(state_field "$TMP/stub-d.json" '.claims')" = "1"
check "wrapper stale: seen holds both ids" \
  test "$(wc -l < "$BASE_D/state/seen.txt")" = "2"
# D3: wrapper with a missing hook path -> config error, exit 2.
env KANSO_RELAY_URL="$RELAY_URL_D" KANSO_RELAY_TOKEN_FILE="$TMP/token-file" \
  HOOK_BASE_DIR="$BASE_D" KANSO_RELAY_FALLBACK_HOOK_SH="/nonexistent/hook.sh" \
  bash "$WRAPPER" >>"$BASE_D.wrapper.log" 2>&1
check "wrapper missing-hook: exits 2" test "$?" = "2"

echo "---"
echo "fallback.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
