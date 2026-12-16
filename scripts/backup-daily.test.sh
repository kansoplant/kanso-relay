#!/usr/bin/env bash
# Test for scripts/backup-daily.sh — daily pg_dump + rotation.
# Uses a scratch database (created and dropped by this test) and a
# temp backup dir; no real backup is ever touched.
# Run:  bash scripts/backup-daily.test.sh
# Exit 0 = all cases pass; non-zero = at least one case failed.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SCRIPT_DIR/backup-daily.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Scratch DB, created as the postgres superuser like
# scripts/drill-prep-verify.sh does; dropped at the end.
TEST_DB="kanso_relay_backup_daily_test"
sudo -n -u postgres psql -v ON_ERROR_STOP=1 -tAc \
  "DROP DATABASE IF EXISTS \"$TEST_DB\";" >/dev/null
sudo -n -u postgres psql -v ON_ERROR_STOP=1 -tAc \
  "CREATE DATABASE \"$TEST_DB\" OWNER kanso_relay;" >/dev/null
trap 'sudo -n -u postgres psql -tAc "DROP DATABASE IF EXISTS \"'"$TEST_DB"'\";" >/dev/null 2>&1; rm -rf "$TMP"' EXIT

# Dev DB password: DATABASE_PASSWORD wins, else .env.example — the
# same source scripts/bootstrap-dev.sh uses. Never hardcode it here.
dev_password() {
  if [[ -n "${DATABASE_PASSWORD:-}" ]]; then printf '%s' "$DATABASE_PASSWORD"; return 0; fi
  grep -E '^DATABASE_PASSWORD=' "$SCRIPT_DIR/../.env.example" | head -n 1 \
    | cut -d= -f2- | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'
}

export PGHOST=localhost PGPORT=5432 PGUSER=kanso_relay
export PGPASSWORD="$(dev_password)" PGDATABASE="$TEST_DB"
export BACKUP_DIR="$TMP/backups"
mkdir -p "$BACKUP_DIR" "$TMP/assets/uploads/asset-1"
printf "encrypted-chunk-fixture" > "$TMP/assets/uploads/asset-1/0"

# Seed one row so the dump has identifiable content.
PGPASSWORD="$(dev_password)" psql -w -h localhost -U kanso_relay -d "$TEST_DB" \
  -v ON_ERROR_STOP=1 -q -c \
  "CREATE TABLE probe (id int PRIMARY KEY, label text);
   INSERT INTO probe VALUES (1, 'backup-daily-test-row');" >/dev/null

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

TODAY="$(date +%F)"
FILE="$BACKUP_DIR/backup-$TODAY.sql"

# --- Dry-run: writes nothing -------------------------------------------
dry_out="$(bash "$SCRIPT" --dir "$BACKUP_DIR" --asset-dir "$TMP/assets" --dry-run)"
check "dry-run writes no dump file" test ! -e "$FILE"
check "dry-run names the file it would write" grep -q "backup-$TODAY.sql" <<<"$dry_out"
check "dry-run names the asset archive it would write" grep -q "backup-$TODAY-assets.tar.gz" <<<"$dry_out"

# --- Real run: dump written, mode 600, content present ------------------
real_out="$(bash "$SCRIPT" --dir "$BACKUP_DIR" --asset-dir "$TMP/assets")"
check "real run writes today's dump" test -f "$FILE"
check "dump file is mode 600" test "$(stat -c %a "$FILE")" = "600"
check "dump is non-empty" test -s "$FILE"
check "dump contains the seeded row" grep -q "backup-daily-test-row" "$FILE"
check "dump reports sha256" grep -q "sha256" <<<"$real_out"
check "asset archive is written" test -s "$BACKUP_DIR/backup-$TODAY-assets.tar.gz"
check "manifest verifies DB and asset archive" \
  bash -c "cd '$BACKUP_DIR' && sha256sum -c 'backup-$TODAY-manifest.sha256'"
check "second run without --force refuses to overwrite" \
  bash -c "! bash \"$SCRIPT\" --dir \"$BACKUP_DIR\" --asset-dir \"$TMP/assets\" >/dev/null 2>&1"

# --- Rotation: an 8-day-old backup is pruned by the same run ------------
touch -d "8 days ago" "$BACKUP_DIR/backup-old.sql"
bash "$SCRIPT" --dir "$BACKUP_DIR" --asset-dir "$TMP/assets" --force >/dev/null
check "real run prunes the 8-day-old backup" test ! -e "$BACKUP_DIR/backup-old.sql"
check "real run keeps today's dump" test -f "$FILE"

# --- Refusals ------------------------------------------------------------
check "missing directory exits non-zero" \
  bash -c "! bash \"$SCRIPT\" --dir \"$TMP/no-such-dir\" >/dev/null 2>&1"
check "missing asset directory exits non-zero" \
  bash -c "! env -u ASSET_STORAGE_DIR bash \"$SCRIPT\" --dir \"$BACKUP_DIR\" --force >/dev/null 2>&1"
check "missing asset directory dry-run exits non-zero" \
  bash -c "! env -u ASSET_STORAGE_DIR bash \"$SCRIPT\" --dir \"$BACKUP_DIR\" --dry-run >/dev/null 2>&1"
check "root directory is refused" \
  bash -c "! bash \"$SCRIPT\" --dir / >/dev/null 2>&1"

echo "backup-daily: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
