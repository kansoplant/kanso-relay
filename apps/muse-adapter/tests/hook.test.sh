#!/usr/bin/env bash
# Hook v2 decision tests with a stub runtime and stub curl.
# No Relay server, network or real token is involved.
set -euo pipefail
cd "$(dirname "$0")/.."
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/state"
printf 'test-token\n' > "$TMP/token"

cat > "$TMP/runtime.sh" <<'EOF'
wake() { echo "DECISION wake $1 $2"; exit 0; }
silent() { echo "DECISION silent $1"; exit 0; }
log() { echo "LOG $1 $2" >&2; }
EOF
cat > "$TMP/bin/curl" <<'EOF'
#!/usr/bin/env bash
# Emit the queue fixture named by $QUEUE_FIXTURE, honouring -o/-w.
out=""; fmt=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -w) fmt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "${QUEUE_HTTP:-200}" != "200" ]; then
  printf '{}' > "$out"; printf '%s' "$QUEUE_HTTP"; exit 0
fi
cat "$QUEUE_FIXTURE" > "$out"
printf '200'
EOF
chmod +x "$TMP/bin/curl"

run_hook() {
  PATH="$TMP/bin:$PATH" \
  HATCH_HOOK_RUNTIME="$TMP/runtime.sh" \
  KANSO_ADAPTER_ENV_FILE="$TMP/no-env-file" \
  KANSO_RELAY_URL="http://relay.invalid" \
  KANSO_RELAY_TOKEN_FILE="$TMP/token" \
  KANSO_ADAPTER_STATE_DIR="$TMP/state" \
  QUEUE_FIXTURE="$1" QUEUE_HTTP="${2:-200}" \
  HATCH_HOOK_DRY_RUN="${3:-0}" \
    bash ./hook-v2.sh
}
expect() { # expect <label> <needle> <output>
  case "$3" in
    *"$2"*) echo "ok - $1" ;;
    *) echo "FAIL - $1: expected [$2] in [$3]" >&2; exit 1 ;;
  esac
}

printf '{"total":0,"data":[]}' > "$TMP/empty.json"
expect "empty queue is silent" "silent kanso-relay queue empty" \
  "$(run_hook "$TMP/empty.json")"

printf '{"total":2,"data":[{"messageId":"m2"},{"messageId":"m1"}]}' \
  > "$TMP/pending.json"
OUT="$(run_hook "$TMP/pending.json")"
expect "pending set wakes" "DECISION wake" "$OUT"
expect "wake payload is sorted ids + count" \
  '"pending_message_ids":["m1","m2"]' "$OUT"
expect "same set coalesces" "silent kanso-relay coalesce cooldown" \
  "$(run_hook "$TMP/pending.json")"

printf '{"total":3,"data":[{"messageId":"m3"}]}' > "$TMP/pending2.json"
expect "new set wakes again" "DECISION wake" \
  "$(run_hook "$TMP/pending2.json")"

NOW_MS="$(date +%s%3N)"
printf '{"worker_start_ms":%s,"pid":1}' "$NOW_MS" > "$TMP/state/busy.json"
expect "fresh busy marker defers" "worker busy" \
  "$(run_hook "$TMP/pending2.json")"
OLD_MS=$(( NOW_MS - 700000 ))
printf '{"worker_start_ms":%s,"pid":1}' "$OLD_MS" > "$TMP/state/busy.json"
printf '{"total":1,"data":[{"messageId":"m9"}]}' > "$TMP/pending3.json"
expect "stale busy marker does not defer" "DECISION wake" \
  "$(run_hook "$TMP/pending3.json")"
rm -f "$TMP/state/busy.json"

expect "unreachable relay is silent" "silent relay unreachable" \
  "$(run_hook "$TMP/pending3.json" 503)"

BEFORE="$(cat "$TMP/state/hook-state/last_ids.json")"
printf '{"total":1,"data":[{"messageId":"m10"}]}' > "$TMP/pending4.json"
expect "dry run still decides wake" "DECISION wake" \
  "$(run_hook "$TMP/pending4.json" 200 1)"
AFTER="$(cat "$TMP/state/hook-state/last_ids.json")"
[ "$BEFORE" = "$AFTER" ] || { echo "FAIL - dry run wrote state" >&2; exit 1; }
echo "ok - dry run writes no state"
echo "all hook tests passed"
