#!/usr/bin/env bash
# KANSO Relay — daily production backup (pg_dump + rotation).
#
# Takes one logical dump of the relay PostgreSQL database into a dated
# file, then prunes backups older than the retention window with
# scripts/backup-rotate.sh (dry-run first, then the real run).
#
# This script is the SCHEDULED MECHANISM only. The schedule itself
# (when it runs), the storage location and encryption at rest are
# Owner decisions (production guide D-8, docs/operations/
# production-readiness.md blocker 4). Until the Owner decides them,
# run this by hand (dry-run first) or from the operator's own cron —
# do not wire it into the relay service itself.
#
# Usage:
#   scripts/backup-daily.sh [--dir DIR] [--force] [--dry-run]
#     --dir DIR   backup directory (default: /var/backups/kanso-relay)
#     --force     overwrite today's dump file if it already exists
#     --dry-run   print what would happen; write/delete nothing
#
# Connection comes from the environment (PGHOST, PGPORT, PGUSER,
# PGDATABASE, PGPASSWORD), exactly like pg_dump itself. Defaults match
# the dev setup (localhost:5432, kanso_relay / kanso_relay_dev) — set
# them explicitly for production; never rely on defaults there.
# The password is never printed. The dump file is mode 600.
#
# Exit 0 = dump written (and rotation done); non-zero = nothing was
# written or rotation failed (the dump itself is kept for inspection).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROTATE_SCRIPT="$SCRIPT_DIR/backup-rotate.sh"

DIR="/var/backups/kanso-relay"
FORCE=0
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="$2"; shift 2 ;;
    --force) FORCE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    *) echo "backup-daily: unknown argument: $1" >&2; exit 2 ;;
  esac
done

# Safety: never dump into an empty, root or non-existent directory.
if [ -z "$DIR" ] || [ "$DIR" = "/" ]; then
  echo "backup-daily: refusing unsafe backup directory '$DIR'" >&2
  exit 2
fi
if [ ! -d "$DIR" ]; then
  echo "backup-daily: backup directory does not exist: $DIR" >&2
  exit 2
fi

PGHOST="${PGHOST:-localhost}"
PGPORT="${PGPORT:-5432}"
PGUSER="${PGUSER:-kanso_relay}"
PGDATABASE="${PGDATABASE:-kanso_relay}"

TODAY="$(date +%F)"
FILE="$DIR/backup-$TODAY.sql"

if [ -e "$FILE" ] && [ "$FORCE" -eq 0 ]; then
  echo "backup-daily: $FILE already exists (use --force to overwrite)" >&2
  exit 2
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "backup-daily: dry-run — would write $FILE"
  echo "backup-daily: dry-run — pg_dump -h $PGHOST -p $PGPORT -U $PGUSER -d $PGDATABASE"
  bash "$ROTATE_SCRIPT" --dir "$DIR" --dry-run
  exit 0
fi

command -v pg_dump >/dev/null 2>&1 || { echo "backup-daily: pg_dump not found" >&2; exit 2; }

# PGPASSWORD (when set) is passed through the environment to pg_dump;
# it is never echoed. Use a temp file so a failed dump leaves no
# partial file behind under the backup name.
TMP_FILE="$(mktemp "$DIR/.backup-tmp-XXXXXX")"
trap 'rm -f "$TMP_FILE"' EXIT

if ! pg_dump -w -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -f "$TMP_FILE"; then
  echo "backup-daily: pg_dump failed; no backup written" >&2
  exit 1
fi

SIZE="$(wc -c < "$TMP_FILE")"
if [ "$SIZE" -eq 0 ]; then
  echo "backup-daily: pg_dump produced an empty file; refusing to keep it" >&2
  exit 1
fi

mv "$TMP_FILE" "$FILE"
chmod 600 "$FILE"
trap - EXIT
SHA="$(sha256sum "$FILE" | awk '{print $1}')"
echo "backup-daily: wrote $FILE ($SIZE bytes, sha256 $SHA)"

# Rotation: dry-run first (lists what would go), then the real run.
bash "$ROTATE_SCRIPT" --dir "$DIR" --dry-run
bash "$ROTATE_SCRIPT" --dir "$DIR"
