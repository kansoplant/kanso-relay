#!/usr/bin/env bash
# Test for scripts/backup-assets.sh — synthetic encrypted-chunk files only.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SCRIPT_DIR/backup-assets.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/assets/uploads/asset-1" "$TMP/backups"
printf 'encrypted-chunk-fixture' > "$TMP/assets/uploads/asset-1/0"

pass=0
fail=0
check() {
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then
    echo "PASS: $name"; pass=$((pass + 1))
  else
    echo "FAIL: $name"; fail=$((fail + 1))
  fi
}

OUTPUT="$TMP/backups/backup-2026-12-16-assets.tar.gz"
out="$(bash "$SCRIPT" --asset-dir "$TMP/assets" --output "$OUTPUT")"
check "archive is written" test -s "$OUTPUT"
check "archive is mode 600" test "$(stat -c %a "$OUTPUT")" = "600"
check "archive reports sha256" grep -q "sha256" <<<"$out"
check "archive contains encrypted chunk path" \
  bash -c "tar -tzf '$OUTPUT' | grep -qx './uploads/asset-1/0'"

mkdir -p "$TMP/restore"
tar -xzf "$OUTPUT" -C "$TMP/restore"
check "restore drill recovers chunk bytes" \
  grep -qx "encrypted-chunk-fixture" "$TMP/restore/uploads/asset-1/0"
check "second run without --force refuses overwrite" \
  bash -c "! bash '$SCRIPT' --asset-dir '$TMP/assets' --output '$OUTPUT' >/dev/null 2>&1"
check "missing asset directory exits non-zero" \
  bash -c "! bash '$SCRIPT' --asset-dir '$TMP/no-such-dir' --output '$TMP/backups/x.tar.gz' >/dev/null 2>&1"

echo "backup-assets: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
