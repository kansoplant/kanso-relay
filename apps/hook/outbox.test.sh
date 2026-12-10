#!/usr/bin/env bash
# Test for apps/hook/outbox.sh — stub relay (python3 stdlib), no real
# relay, no network beyond localhost.
# Run:  bash apps/hook/outbox.test.sh
# Exit 0 = all cases pass; non-zero = at least one case failed.
set -uo pipefail

OUTBOX="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/outbox.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

export OUTBOX_FILE="$TMP/outbox/outbox.jsonl"
export RELAY_TOKEN="kr_test_token_for_outbox_tests_only"
# Fast retries in tests (production defaults are 10 s / 300 s).
export OUTBOX_BACKOFF_BASE_SECONDS=0
export OUTBOX_BACKOFF_MAX_SECONDS=0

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

THREAD_ID="3f8a2c1e-0000-4000-8000-000000000020"
DEAD_PORT=18799   # nothing listens here: simulates "relay down"
OK_PORT=18732
REJ_PORT=18733

# Stub relay: POST /threads/<id>/messages. Mode "ok" stores each new
# idempotencyKey (201) and answers 200 {duplicate:true} for a seen key;
# mode "fail422" rejects everything with 422. Every NEW message is
# appended as one JSON line to the log file.
cat > "$TMP/stub.py" <<'PYEOF'
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

log_path, mode, port = sys.argv[1], sys.argv[2], int(sys.argv[3])
seen = set()

class H(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = json.loads(self.rfile.read(n).decode() or '{}')
        if mode == 'fail422':
            code, payload = 422, {"error": {"code": "VALIDATION_ERROR", "message": "bad request"}}
        elif body.get('idempotencyKey') in seen:
            code, payload = 200, {"messageId": "msg-dup", "status": "queued", "duplicate": True}
        else:
            seen.add(body.get('idempotencyKey'))
            with open(log_path, 'a') as f:
                f.write(json.dumps({"threadId": self.path.split('/')[2],
                                    "key": body.get('idempotencyKey'),
                                    "text": body.get('text')}) + '\n')
            code, payload = 201, {"messageId": "msg-%d" % len(seen),
                                  "status": "queued", "duplicate": False}
        data = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def log_message(self, *a):
        pass

ThreadingHTTPServer(('127.0.0.1', port), H).serve_forever()
PYEOF

start_stub() { # start_stub <mode> <port> <logfile>
  : > "$3"
  python3 "$TMP/stub.py" "$3" "$1" "$2" >"$TMP/stub-$2.log" 2>&1 &
  STUB_PID=$!
  for _ in $(seq 1 50); do
    curl -s -o /dev/null -X POST "http://127.0.0.1:$2/threads/$THREAD_ID/messages" \
      -H 'Content-Type: application/json' -d '{"text":"probe","idempotencyKey":"probe-key"}' \
      && break
    sleep 0.1
  done
  # The readiness probe stored "probe-key"; clear the log so tests count
  # only their own messages. (The key stays in the stub's seen set.)
  : > "$3"
}
stop_stub() {
  kill "$STUB_PID" 2>/dev/null || true
  wait "$STUB_PID" 2>/dev/null || true
}

# --- Case 1 (A13, relay down): send 3 -> all spooled, in order. ---
export RELAY_API_URL="http://127.0.0.1:$DEAD_PORT"
bash "$OUTBOX" send --thread-id "$THREAD_ID" --text "outbox one" >"$TMP/s1.json" 2>"$TMP/s1.err"
check "send 1 while down exits 0 (spooled)" test "$?" = "0"
bash "$OUTBOX" send --thread-id "$THREAD_ID" --text "outbox two" >"$TMP/s2.json" 2>"$TMP/s2.err"
bash "$OUTBOX" send --thread-id "$THREAD_ID" --text "outbox three" >"$TMP/s3.json" 2>"$TMP/s3.err"
check "send reports spooled" jq -e '.status == "spooled"' "$TMP/s1.json"
check "spool holds 3 lines" test "$(wc -l < "$OUTBOX_FILE")" = "3"
check "spooled keys are distinct" \
  test "$(jq -r '.idempotencyKey' "$OUTBOX_FILE" | sort -u | wc -l)" = "3"
check "spooled texts keep order" \
  test "$(jq -r '.text' "$OUTBOX_FILE" | tr '\n' ' ')" = "outbox one outbox two outbox three "
check "status reports pending 3" \
  bash -c "bash \"$OUTBOX\" status | jq -e '.pending == 3'"

# --- Case 2 (A13, relay back): drain sends all 3 exactly once, in order. ---
start_stub ok "$OK_PORT" "$TMP/received.jsonl"
export RELAY_API_URL="http://127.0.0.1:$OK_PORT"
SPOOLED_KEYS="$(jq -r '.idempotencyKey' "$OUTBOX_FILE" | tr '\n' ' ')"
bash "$OUTBOX" drain >"$TMP/d1.json" 2>"$TMP/d1.err"
check "drain exits 0" test "$?" = "0"
check "drain reports sent 3" jq -e '.status == "drained" and .sent == 3' "$TMP/d1.json"
check "stub stored exactly 3 messages" test "$(wc -l < "$TMP/received.jsonl")" = "3"
check "stub received the spooled keys in order" \
  test "$(jq -r '.key' "$TMP/received.jsonl" | tr '\n' ' ')" = "$SPOOLED_KEYS"
check "spool is empty after drain" test "$(wc -l < "$OUTBOX_FILE")" = "0"
check "no .processing file left after drain" test '!' -e "${OUTBOX_FILE%.jsonl}.processing"
bash "$OUTBOX" drain >"$TMP/d2.json" 2>"$TMP/d2.err"
check "second drain is a no-op" jq -e '.status == "drained" and .sent == 0' "$TMP/d2.json"
check "second drain sent nothing new" test "$(wc -l < "$TMP/received.jsonl")" = "3"

# --- Case 3: direct send while relay is up (no spool). ---
bash "$OUTBOX" send --thread-id "$THREAD_ID" --text "direct hello" >"$TMP/s4.json" 2>"$TMP/s4.err"
check "direct send reports sent" jq -e '.status == "sent"' "$TMP/s4.json"
check "direct send did not spool" test "$(wc -l < "$OUTBOX_FILE")" = "0"
check "stub stored the direct message" test "$(wc -l < "$TMP/received.jsonl")" = "4"
DIRECT_KEY="$(jq -r '.idempotencyKey' "$TMP/s4.json")"

# --- Case 4: duplicate safety — a spooled key the relay already saw. ---
jq -nc --arg th "$THREAD_ID" --arg k "$DIRECT_KEY" \
  '{threadId: $th, text: "direct hello", idempotencyKey: $k}' >> "$OUTBOX_FILE"
bash "$OUTBOX" drain >"$TMP/d3.json" 2>"$TMP/d3.err"
check "re-drain of a seen key exits 0" test "$?" = "0"
check "stub still stores only 4 messages (no duplicate)" \
  test "$(wc -l < "$TMP/received.jsonl")" = "4"
check "duplicate entry removed from spool" test "$(wc -l < "$OUTBOX_FILE")" = "0"
stop_stub

# --- Case 5: drain against a dead relay keeps entries and exits 1. ---
export RELAY_API_URL="http://127.0.0.1:$DEAD_PORT"
for t in "keep one" "keep two"; do
  jq -nc --arg th "$THREAD_ID" --arg k "$(cat /proc/sys/kernel/random/uuid)" --arg tx "$t" \
    '{threadId: $th, text: $tx, idempotencyKey: $k}' >> "$OUTBOX_FILE"
done
OUTBOX_DRAIN_MAX_ATTEMPTS=2 bash "$OUTBOX" drain >"$TMP/d4.json" 2>"$TMP/d4.err"
check "drain against dead relay exits 1" test "$?" = "1"
check "entries preserved after failed drain" test "$(wc -l < "$OUTBOX_FILE")" = "2"
check "failed drain reports pending 2" jq -e '.status == "partial" and .pending == 2' "$TMP/d4.json"

# --- Case 6: permanent rejection (422) is not spooled; drain drops it. ---
start_stub fail422 "$REJ_PORT" "$TMP/received422.jsonl"
export RELAY_API_URL="http://127.0.0.1:$REJ_PORT"
bash "$OUTBOX" send --thread-id "$THREAD_ID" --text "bad request" >"$TMP/s5.json" 2>"$TMP/s5.err"
check "422 send exits 1 (not spooled)" test "$?" = "1"
check "422 send spooled nothing new" test "$(wc -l < "$OUTBOX_FILE")" = "2"
# Drain against the 422 stub drops every rejected entry and exits 0.
bash "$OUTBOX" drain >"$TMP/d5.json" 2>"$TMP/d5.err"
check "drain drops 422 entries and exits 0" test "$?" = "0"
check "all rejected entries dropped" test "$(wc -l < "$OUTBOX_FILE")" = "0"
check "422 stub stored nothing" test "$(wc -l < "$TMP/received422.jsonl")" = "0"
stop_stub

# --- Case 7: a corrupt spool line is dropped and drain continues. ---
start_stub ok "$OK_PORT" "$TMP/received2.jsonl"
export RELAY_API_URL="http://127.0.0.1:$OK_PORT"
jq -nc --arg th "$THREAD_ID" --arg k "$(cat /proc/sys/kernel/random/uuid)" \
  '{threadId: $th, text: "good one", idempotencyKey: $k}' >> "$OUTBOX_FILE"
printf 'this is not json\n' >> "$OUTBOX_FILE"
jq -nc --arg th "$THREAD_ID" --arg k "$(cat /proc/sys/kernel/random/uuid)" \
  '{threadId: $th, text: "good two", idempotencyKey: $k}' >> "$OUTBOX_FILE"
bash "$OUTBOX" drain >"$TMP/d6.json" 2>"$TMP/d6.err"
check "drain past a corrupt line exits 0" test "$?" = "0"
check "drain sent the 2 good entries" jq -e '.status == "drained" and .sent == 2' "$TMP/d6.json"
check "stub stored the 2 good entries" test "$(wc -l < "$TMP/received2.jsonl")" = "2"
check "corrupt line dropped, spool empty" test "$(wc -l < "$OUTBOX_FILE")" = "0"
stop_stub

echo "outbox.test: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
