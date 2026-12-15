#!/usr/bin/env bash
# Test for scripts/backup-rotate.sh — rotation by file age, dry-run
# first, then a real run. All files are synthetic, in a temp dir;
# no real backup is ever touched. Run:  bash scripts/backup-rotate.test.sh
# Exit 0 = all cases pass; non-zero = at least one case failed.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SCRIPT_DIR/backup-rotate.sh"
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

# --- Fixture: one temp backup dir with controlled mtimes ---------------
# old.sql: 8 days old -> past retention (7), must be deleted.
# boundary.sql: exactly 7 days old -> NOT past retention, must be kept
#   (find -mtime +7 needs strictly more than 7 * 24 h).
# young.sql: 6 days old -> kept. fresh.sql.gz: 1 hour old -> kept.
# notes.txt: 30 days old but wrong name -> kept.
# sub/backup-old.sql: 30 days old but in a subdirectory -> kept.
# old-link.sql: symlink to old.sql -> the link itself is never deleted.
mkdir -p "$TMP/backups/sub"
touch -d "8 days ago" "$TMP/backups/backup-old.sql"
touch -d "8 days ago" "$TMP/backups/backup-old-assets.tar.gz"
touch -d "8 days ago" "$TMP/backups/backup-old-manifest.sha256"
touch -d "7 days ago" "$TMP/backups/backup-boundary.sql"
touch -d "6 days ago" "$TMP/backups/backup-young.sql"
touch -d "1 hour ago" "$TMP/backups/backup-fresh.sql.gz"
touch -d "30 days ago" "$TMP/backups/notes.txt"
touch -d "30 days ago" "$TMP/backups/sub/backup-old.sql"
ln -s backup-old.sql "$TMP/backups/backup-old-link.sql"

# --- Dry-run: lists the expired file, deletes nothing ------------------
dry_out="$(bash "$SCRIPT" --dir "$TMP/backups" --dry-run)"
check "dry-run lists the expired file" grep -q "backup-old.sql" <<<"$dry_out"
check "dry-run deletes nothing (old file still there)" test -f "$TMP/backups/backup-old.sql"
check "dry-run reports 3 files would be deleted" grep -q "3 file(s) would be deleted" <<<"$dry_out"

# --- Real run: deletes only the expired file --------------------------
real_out="$(bash "$SCRIPT" --dir "$TMP/backups")"
check "real run deletes the 8-day-old backup" test ! -e "$TMP/backups/backup-old.sql"
check "real run keeps the exactly-7-day-old backup" test -f "$TMP/backups/backup-boundary.sql"
check "real run deletes the 8-day-old asset archive" test ! -e "$TMP/backups/backup-old-assets.tar.gz"
check "real run deletes the 8-day-old manifest" test ! -e "$TMP/backups/backup-old-manifest.sha256"
check "real run keeps the 6-day-old backup" test -f "$TMP/backups/backup-young.sql"
check "real run keeps the fresh .gz backup" test -f "$TMP/backups/backup-fresh.sql.gz"
check "real run keeps the non-matching old file" test -f "$TMP/backups/notes.txt"
check "real run keeps the old backup in a subdirectory" test -f "$TMP/backups/sub/backup-old.sql"
check "real run does not delete the symlink" test -L "$TMP/backups/backup-old-link.sql"
check "real run reports 3 files deleted" grep -q "deleted 3 file(s)" <<<"$real_out"

# --- Second run: nothing left to delete --------------------------------
second_out="$(bash "$SCRIPT" --dir "$TMP/backups")"
check "second run is a no-op" grep -q "deleted 0 file(s)" <<<"$second_out"

# --- Custom retention: 3 days deletes everything older than 3 days -----
touch -d "4 days ago" "$TMP/backups/backup-four.sql"
bash "$SCRIPT" --dir "$TMP/backups" --retention-days 3 >/dev/null
check "custom retention 3 deletes the 4-day-old backup" test ! -e "$TMP/backups/backup-four.sql"
check "custom retention 3 deletes the 7-day-old backup too" test ! -e "$TMP/backups/backup-boundary.sql"
check "custom retention 3 deletes the 6-day-old backup too" test ! -e "$TMP/backups/backup-young.sql"
check "custom retention 3 keeps the fresh .gz backup" test -f "$TMP/backups/backup-fresh.sql.gz"
check "custom retention 3 keeps the non-matching old file" test -f "$TMP/backups/notes.txt"

# --- Errors -------------------------------------------------------------
check "missing directory exits non-zero" bash -c "bash '$SCRIPT' --dir '$TMP/nope' >/dev/null 2>&1; test \$? -ne 0"
check "refuses root directory" bash -c "bash '$SCRIPT' --dir / >/dev/null 2>&1; test \$? -ne 0"
check "invalid retention exits non-zero" bash -c "bash '$SCRIPT' --dir '$TMP/backups' --retention-days abc >/dev/null 2>&1; test \$? -ne 0"
check "unknown argument exits non-zero" bash -c "bash '$SCRIPT' --bogus >/dev/null 2>&1; test \$? -ne 0"

echo "---"
echo "backup-rotate: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
