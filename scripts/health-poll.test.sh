#!/usr/bin/env bash
# Test for scripts/health-poll.sh — polls a stub /health endpoint.
# No relay, no network beyond localhost. Run: bash scripts/health-poll.test.sh
# Exit 0 = all cases pass; non-zero = at least one case failed.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SCRIPT_DIR/health-poll.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"; kill $STUB_PID 2>/dev/null || true' EXIT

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

# Stub /health server: mode is read from a file so one server can
# switch responses between cases.
cat > "$TMP/stub.py" <<'PY'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

mode_file = sys.argv[1]
port = int(sys.argv[2])

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        mode = open(mode_file).read().strip()
        if mode == "ok":
            body, code = {"status": "ok", "database": "ok",
                          "queueDepth": 3, "deadLetterCount": 0}, 200
        elif mode == "degraded":
            body, code = {"status": "degraded", "database": "error",
                          "queueDepth": 3, "deadLetterCount": 1}, 200
        elif mode == "badjson":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b"not json{")
            return
        else:  # "error"
            body, code = {"error": "boom"}, 500
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def log_message(self, *a):
        pass

HTTPServer(("127.0.0.1", port), H).serve_forever()
PY

PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"
echo ok > "$TMP/mode"
python3 "$TMP/stub.py" "$TMP/mode" "$PORT" >>"$TMP/stub.log" 2>&1 &
STUB_PID=$!
sleep 1
kill -0 "$STUB_PID" 2>/dev/null || { echo "FAIL: stub did not start"; cat "$TMP/stub.log"; exit 1; }

URL="http://127.0.0.1:$PORT/health"
LOG="$TMP/poll.log"

# --- Healthy -------------------------------------------------------------
echo ok > "$TMP/mode"
bash "$SCRIPT" --url "$URL" --log-file "$LOG"
check "healthy /health exits 0" test $? -eq 0
check "healthy log line records ok + queue depth" \
  bash -c "grep -q 'result=ok' '$LOG' && grep -q 'queueDepth=3' '$LOG'"
check "healthy log line records status/database ok" \
  grep -q "status=ok database=ok" "$LOG"

# --- Degraded (HTTP 200 but database error) ------------------------------
echo degraded > "$TMP/mode"
bash "$SCRIPT" --url "$URL" --log-file "$LOG" || true
check "degraded /health exits non-zero" \
  bash -c "! bash \"$SCRIPT\" --url \"$URL\" --log-file \"$LOG\" >/dev/null 2>&1"
check "degraded log line records UNHEALTHY + deadLetterCount" \
  grep -q "status=degraded database=error queueDepth=3 deadLetterCount=1 result=UNHEALTHY" "$LOG"

# --- HTTP 500 ------------------------------------------------------------
echo error > "$TMP/mode"
check "HTTP 500 exits non-zero" \
  bash -c "! bash \"$SCRIPT\" --url \"$URL\" --log-file \"$LOG\" >/dev/null 2>&1"

# --- Unparsable body -----------------------------------------------------
echo badjson > "$TMP/mode"
check "unparsable body exits non-zero" \
  bash -c "! bash \"$SCRIPT\" --url \"$URL\" --log-file \"$LOG\" >/dev/null 2>&1"

# --- Unreachable ---------------------------------------------------------
kill "$STUB_PID"; STUB_PID=""; sleep 0.5
check "unreachable host exits non-zero" \
  bash -c "! bash \"$SCRIPT\" --url \"$URL\" --log-file \"$LOG\" >/dev/null 2>&1"
check "unreachable log line records UNHEALTHY" \
  grep -q "result=UNHEALTHY" "$LOG"

# --- Usage errors --------------------------------------------------------
check "missing --url exits 2" \
  bash -c "bash \"$SCRIPT\" >/dev/null 2>&1; test \$? -eq 2"
check "unknown argument exits 2" \
  bash -c "bash \"$SCRIPT\" --bogus >/dev/null 2>&1; test \$? -eq 2"

echo "health-poll: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
