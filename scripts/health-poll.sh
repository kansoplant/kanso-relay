#!/usr/bin/env bash
# KANSO Relay — external health poller (A3 monitoring, minimal form).
#
# Polls GET /health from OUTSIDE the production host (a poller on the
# same host cannot notice the host itself going down) and appends one
# line per poll to a log file. Healthy = HTTP 200 with
# {"status":"ok","database":"ok"}. Anything else is unhealthy.
#
# This script is the POLLING MECHANISM only. Where it runs (which
# machine / cron / systemd timer) and WHO gets the alert are Owner
# decisions (production guide G-4, docs/operations/
# production-readiness.md blocker 7). Until the Owner decides them,
# run it by hand or from the operator's own cron and read the log —
# the script itself sends no alert anywhere.
#
# Usage:
#   scripts/health-poll.sh --url https://<relay-host>/health [--log-file FILE] [--timeout SECS]
#
# Exit 0 = healthy; 1 = unhealthy (unreachable, non-200, degraded
# status, or unparsable body); 2 = usage error. The log line is:
#   <ISO-8601 UTC> <url> <http-code|unreachable> status=<...> database=<...> queueDepth=<...> deadLetterCount=<...> result=<ok|UNHEALTHY>
# The script never logs message content or secrets — /health returns
# metadata only.
set -uo pipefail

URL=""
LOG_FILE=""
TIMEOUT=10

while [ $# -gt 0 ]; do
  case "$1" in
    --url) URL="$2"; shift 2 ;;
    --log-file) LOG_FILE="$2"; shift 2 ;;
    --timeout) TIMEOUT="$2"; shift 2 ;;
    *) echo "health-poll: unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$URL" ]; then
  echo "health-poll: --url is required" >&2
  exit 2
fi
command -v curl >/dev/null 2>&1 || { echo "health-poll: curl not found" >&2; exit 2; }
command -v jq >/dev/null 2>&1 || { echo "health-poll: jq not found" >&2; exit 2; }

NOW="$(date -u +%FT%TZ)"
BODY="$(curl -sS -m "$TIMEOUT" -w '\n%{http_code}' "$URL" 2>/dev/null)" || true
HTTP_CODE="$(tail -n 1 <<<"$BODY")"
PAYLOAD="$(sed '$d' <<<"$BODY")"

RESULT="UNHEALTHY"
STATUS="unknown"
DATABASE="unknown"
QUEUE=""
DEAD=""

if [ "$HTTP_CODE" = "200" ] && [ -n "$PAYLOAD" ]; then
  STATUS="$(jq -r '.status // "unknown"' <<<"$PAYLOAD" 2>/dev/null || echo "unparsable")"
  DATABASE="$(jq -r '.database // "unknown"' <<<"$PAYLOAD" 2>/dev/null || echo "unparsable")"
  QUEUE="$(jq -r '.queueDepth // ""' <<<"$PAYLOAD" 2>/dev/null || echo "")"
  DEAD="$(jq -r '.deadLetterCount // ""' <<<"$PAYLOAD" 2>/dev/null || echo "")"
  if [ "$STATUS" = "ok" ] && [ "$DATABASE" = "ok" ]; then
    RESULT="ok"
  fi
fi

LINE="$NOW $URL ${HTTP_CODE:-unreachable} status=$STATUS database=$DATABASE queueDepth=$QUEUE deadLetterCount=$DEAD result=$RESULT"
if [ -n "$LOG_FILE" ]; then
  echo "$LINE" >> "$LOG_FILE"
else
  echo "$LINE"
fi

[ "$RESULT" = "ok" ]
