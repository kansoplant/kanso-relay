#!/usr/bin/env bash
# KANSO Relay — backup rotation (M5 follow-up).
#
# Deletes backup files older than the retention window from a backup
# directory. Retention is BACKUP_RETENTION_DAYS = 7 days, the shared
# constant in packages/shared/src/constants.ts (the default here must
# match it; override only with an explicit flag for a test or a
# one-off run, never silently).
#
# What is deleted, exactly:
# - regular files directly in the backup directory (no recursion,
#   no symlinks followed) whose name matches `backup-*.sql`,
#   `backup-*.sql.gz`, `backup-*-assets.tar.gz` or
#   `backup-*-manifest.sha256` — the naming from docs/recovery/backup-restore.md;
# - and whose modification time is strictly older than the retention
#   window (`find -mtime +N`: more than N * 24 h ago, whole days
#   rounded down — a file exactly 7 days old is KEPT).
# Everything else is left alone: non-matching files, subdirectories,
# symlinks, and files inside the window are never deleted.
#
# Usage:
#   scripts/backup-rotate.sh [--dir DIR] [--retention-days N] [--dry-run]
#
#   --dir DIR            backup directory (default: $KANSO_RELAY_BACKUP_DIR,
#                        else <repo-root>/backups). Must exist.
#   --retention-days N   keep backups newer than N days (default 7).
#   --dry-run            list what WOULD be deleted, delete nothing.
#                        Run this first before any real run.
#
# Safety: the script refuses an empty or root directory, refuses a
# missing directory, and prints every file with its age before
# deleting it. It never touches the live database — it only deletes
# old dump files. Exit 0 on success (including "nothing to delete"),
# non-zero on usage or filesystem errors.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEFAULT_RETENTION_DAYS=7 # must match BACKUP_RETENTION_DAYS (packages/shared/src/constants.ts)

DIR="${KANSO_RELAY_BACKUP_DIR:-$ROOT/backups}"
RETENTION_DAYS="$DEFAULT_RETENTION_DAYS"
DRY_RUN=0

usage() {
  sed -n '2,30p' "${BASH_SOURCE[0]}"
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)
      [[ $# -ge 2 ]] || { echo "backup-rotate: --dir needs a value" >&2; exit 1; }
      DIR="$2"; shift 2 ;;
    --retention-days)
      [[ $# -ge 2 ]] || { echo "backup-rotate: --retention-days needs a value" >&2; exit 1; }
      RETENTION_DAYS="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --help|-h) usage 0 ;;
    *) echo "backup-rotate: unknown argument: $1" >&2; usage 1 ;;
  esac
done

[[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] || {
  echo "backup-rotate: --retention-days must be a non-negative integer, got: $RETENTION_DAYS" >&2
  exit 1
}
[[ -n "$DIR" && "$DIR" != "/" ]] || {
  echo "backup-rotate: refusing an empty or root backup directory" >&2
  exit 1
}
[[ -d "$DIR" ]] || {
  echo "backup-rotate: backup directory does not exist: $DIR" >&2
  exit 1
}

NOW="$(date +%s)"
deleted=0
kept=0

# Candidates: regular files, this directory only, backup naming only,
# modified strictly more than RETENTION_DAYS * 24h ago.
while IFS= read -r -d '' file; do
  mtime="$(stat -c '%Y' "$file")"
  age_days=$(( (NOW - mtime) / 86400 ))
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] would delete: $file (${age_days} days old)"
  else
    echo "deleting: $file (${age_days} days old)"
    rm -f -- "$file"
  fi
  deleted=$((deleted + 1))
done < <(find "$DIR" -maxdepth 1 -type f \
  \( -name 'backup-*.sql' -o -name 'backup-*.sql.gz' \
     -o -name 'backup-*-assets.tar.gz' -o -name 'backup-*-manifest.sha256' \) \
  -mtime "+$RETENTION_DAYS" -print0)

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "backup-rotate: dry-run, $deleted file(s) would be deleted from $DIR (retention ${RETENTION_DAYS} days); nothing was deleted."
else
  echo "backup-rotate: deleted $deleted file(s) from $DIR (retention ${RETENTION_DAYS} days)."
fi
