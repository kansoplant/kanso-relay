#!/usr/bin/env bash
# Test for apps/hook/renew.sh — stub relay server (python3 stdlib), no real
# relay, no AI worker, no network beyond localhost.
# Run:  bash apps/hook/renew.test.sh
# Exit 0 = all cases pass; non-zero = at least one case failed.
set -uo pipefail

RENEW="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/renew.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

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

pid_gone() { # pid_gone <pid> -> true when the process is gone or a zombie
  local st
  st="$(ps -o stat= -p "$1" 2>/dev/null || true)"
  [ -z "$st" ] || [[ "$st" == *Z* ]]
}

BATCH_ID="77777777-7777-4777-8777-777777777777"
PORT=18731
export RELAY_API_URL="http://127.0.0.1:$PORT"
export RELAY_TOKEN="kr_test_token_for_renew_tests_only"

# Stub relay: records every POST /queue/renew body (one JSON line per call)
# into $1; mode "ok" -> 200, mode "fail" -> 422.
cat > "$TMP/stub.py" <<'PYEOF'
import json, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

log_path, mode, port = sys.argv[1], sys.argv[2], int(sys.argv[3])

class H(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = self.rfile.read(n).decode()
        with open(log_path, 'a') as f:
            f.write(body + '\n')
        if mode == 'fail':
            code, payload = 422, {"error": {"code": "VALIDATION_ERROR", "message": "Lease expired"}}
        else:
            code, payload = 200, {
                "batchId": json.loads(body).get("batchId"),
                "leaseSeconds": 300,
                "leasedUntil": "2026-12-07T00:05:00.000Z",
                "renewed": ["entry-1"], "notRenewable": [],
            }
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

start_stub() { # start_stub <mode> <logfile>
  python3 "$TMP/stub.py" "$2" "$1" "$PORT" >"$TMP/stub.log" 2>&1 &
  STUB_PID=$!
  for _ in $(seq 1 50); do
    curl -s -o /dev/null -X POST "$RELAY_API_URL/queue/renew" \
      -H 'Content-Type: application/json' -d '{}' && break
    sleep 0.1
  done
  # The readiness probe above is itself logged; clear it so tests count
  # only the renew.sh calls.
  : > "$2"
}
stop_stub() {
  kill "$STUB_PID" 2>/dev/null || true
  wait "$STUB_PID" 2>/dev/null || true
}

# --- Case 1: renews repeatedly while the worker lives, stops when it exits. ---
: > "$TMP/calls1.jsonl"
start_stub ok "$TMP/calls1.jsonl"
sleep 4 &
WORKER_PID=$!
bash "$RENEW" --batch-id "$BATCH_ID" --pid "$WORKER_PID" --interval 1 \
  >"$TMP/renew1.log" 2>&1 &
RENEW_PID=$!
wait "$WORKER_PID" 2>/dev/null || true
# Heartbeat must exit on its own once the worker is gone (bounded wait).
for _ in $(seq 1 50); do
  pid_gone "$RENEW_PID" && break
  sleep 0.1
done
check "heartbeat exits after worker exits" pid_gone "$RENEW_PID"
check "heartbeat renewed at least twice while worker lived" \
  test "$(wc -l < "$TMP/calls1.jsonl")" -ge 2
check "heartbeat sent the batch id every time" \
  jq -e --arg b "$BATCH_ID" '.batchId == $b' "$TMP/calls1.jsonl"
stop_stub

# --- Case 2: a failed renew (422) stops the heartbeat immediately. ---
: > "$TMP/calls2.jsonl"
start_stub fail "$TMP/calls2.jsonl"
bash "$RENEW" --batch-id "$BATCH_ID" --interval 1 \
  >"$TMP/renew2.log" 2>&1
code=$?
check "failed renew exits non-zero" test "$code" -ne 0
check "failed renew tried exactly once" \
  test "$(wc -l < "$TMP/calls2.jsonl")" = "1"
check "failed renew logs the http status" grep -q "http=422" "$TMP/renew2.log"
stop_stub

# --- Case 3: argument / env validation. ---
bash "$RENEW" --interval 1 >"$TMP/renew3.log" 2>&1
check "missing --batch-id exits 2" test "$?" = "2"
env -u KANSO_RELAY_TOKEN -u KANSO_RELAY_TOKEN_FILE RELAY_TOKEN= \
  bash "$RENEW" --batch-id "$BATCH_ID" >"$TMP/renew4.log" 2>&1
check "missing token (all env names) exits 2" test "$?" = "2"

# --- Case 4: hook.sh env names (KANSO_RELAY_URL + token file) work. ---
# The real wake path only carries the hook names; renew.sh used to
# require RELAY_* and exited 2 when the worker prompt told it to run.
: > "$TMP/calls4.jsonl"
start_stub ok "$TMP/calls4.jsonl"
printf '%s\n' "$RELAY_TOKEN" > "$TMP/token"
sleep 3 &
WORKER_PID=$!
env -u RELAY_API_URL -u RELAY_TOKEN \
  KANSO_RELAY_URL="$RELAY_API_URL" KANSO_RELAY_TOKEN_FILE="$TMP/token" \
  bash "$RENEW" --batch-id "$BATCH_ID" --pid "$WORKER_PID" --interval 1 \
  >"$TMP/renew5.log" 2>&1 &
RENEW_PID=$!
wait "$WORKER_PID" 2>/dev/null || true
for _ in $(seq 1 50); do
  pid_gone "$RENEW_PID" && break
  sleep 0.1
done
check "KANSO_RELAY_* env heartbeat exits after worker exits" pid_gone "$RENEW_PID"
check "KANSO_RELAY_* env heartbeat renewed at least twice" \
  test "$(wc -l < "$TMP/calls4.jsonl")" -ge 2
stop_stub

echo "renew.test: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
