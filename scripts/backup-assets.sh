#!/usr/bin/env bash
# KANSO Relay — archive the encrypted asset volume/directory.
#
# Usage:
#   scripts/backup-assets.sh --asset-dir DIR --output FILE [--force]
#
# The archive contains only encrypted asset chunks. Asset/master keys are
# never read or included. Stop API writes (or use a storage snapshot) before
# pairing this archive with a database dump; otherwise the two backups can
# describe different points in time.
set -euo pipefail

ASSET_DIR=""
OUTPUT=""
FORCE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --asset-dir) [ $# -ge 2 ] || { echo "backup-assets: --asset-dir needs a value" >&2; exit 2; }; ASSET_DIR="$2"; shift 2 ;;
    --output) [ $# -ge 2 ] || { echo "backup-assets: --output needs a value" >&2; exit 2; }; OUTPUT="$2"; shift 2 ;;
    --force) FORCE=1; shift ;;
    *) echo "backup-assets: unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$ASSET_DIR" ] || [ "$ASSET_DIR" = "/" ] || [ ! -d "$ASSET_DIR" ]; then
  echo "backup-assets: asset directory does not exist or is unsafe: $ASSET_DIR" >&2
  exit 2
fi
if [ -z "$OUTPUT" ] || [ "$OUTPUT" = "/" ]; then
  echo "backup-assets: output file is required and must be safe" >&2
  exit 2
fi
OUTPUT_DIR="$(dirname "$OUTPUT")"
if [ ! -d "$OUTPUT_DIR" ]; then
  echo "backup-assets: output directory does not exist: $OUTPUT_DIR" >&2
  exit 2
fi
if [ -e "$OUTPUT" ] && [ "$FORCE" -eq 0 ]; then
  echo "backup-assets: $OUTPUT already exists (use --force to overwrite)" >&2
  exit 2
fi
command -v tar >/dev/null 2>&1 || { echo "backup-assets: tar not found" >&2; exit 2; }

TMP_FILE="$(mktemp "$OUTPUT_DIR/.backup-assets-tmp-XXXXXX")"
trap 'rm -f "$TMP_FILE"' EXIT
tar -czf "$TMP_FILE" -C "$ASSET_DIR" .
if [ ! -s "$TMP_FILE" ]; then
  echo "backup-assets: archive is empty; refusing to keep it" >&2
  exit 1
fi
mv "$TMP_FILE" "$OUTPUT"
chmod 600 "$OUTPUT"
trap - EXIT
SHA="$(sha256sum "$OUTPUT" | awk '{print $1}')"
SIZE="$(wc -c < "$OUTPUT")"
echo "backup-assets: wrote $OUTPUT ($SIZE bytes, sha256 $SHA)"
