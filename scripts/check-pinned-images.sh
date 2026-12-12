#!/usr/bin/env bash
# KANSO Relay — fail on container images not pinned by digest
# (finding 4.8a, tightened by Review V2 6.6).
#
# Scans every Dockerfile, Compose file and CI workflow for FROM and
# image: references. Every reference must be `image:<full-version-tag>
# @sha256:<64 hex>` — an exact version tag alone is NOT enough, because
# a tag is a mutable registry name and two pulls can return different
# bytes; the digest (of the multi-arch OCI index/manifest list) is the
# immutable pin. Floating tags also fail: missing (implicit `latest`),
# `latest`, a bare major (`node:22`, `postgres:16`), a bare minor
# (`node:22.23`), or a bare variant (`nginx:alpine`, `nginx:stable`).
# PostgreSQL has no patch component, so `16.16` (major.minor) IS its
# full version tag. To update an image: resolve the new tag's index
# digest from the registry (HEAD .../v2/<image>/manifests/<tag>,
# Docker-Content-Digest) and change tag + digest together.
#
# The check applies the `:(latest|[0-9]+|alpine)$` rule to the
# EXTRACTED tag, not to the raw line: a FROM line carries a trailing
# `AS <stage>` (`FROM node:22 AS build`), so grepping the raw line
# would miss exactly the unpinned tags this script must catch.
#
# Usage: bash scripts/check-pinned-images.sh [--root DIR]
#   --root defaults to the repo root (parent of this script's dir).
# Exit 0 = every image tag pinned; 1 = at least one unpinned tag.
# Run in CI (.github/workflows/ci.yml).
# Test: bash scripts/check-pinned-images.test.sh
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
while [ $# -gt 0 ]; do
  case "$1" in
    --root) ROOT="$2"; shift 2 ;;
    *) echo "check-pinned-images: unknown argument: $1" >&2; exit 2 ;;
  esac
done

fail=0
checked=0

# is_pinned <image-name> <tag> — exit 0 when the tag is pinned.
is_pinned() {
  local image="$1" tag="$2"
  # Empty tag = implicit `latest`.
  [ -n "$tag" ] || return 1
  case "$tag" in
    latest|alpine|stable|mainline) return 1 ;;
  esac
  # Bare major: node:22, postgres:16.
  if [[ "$tag" =~ ^[0-9]+$ ]]; then return 1; fi
  # Bare minor: node:22.23. PostgreSQL is the exception — its
  # versions ARE major.minor (16.16 is the full version).
  if [[ "$tag" =~ ^[0-9]+\.[0-9]+$ ]]; then
    case "$image" in
      postgres) return 0 ;;
      *) return 1 ;;
    esac
  fi
  # Full version (major.minor.patch, optional suffix) or anything else
  # with a version-shaped prefix is pinned.
  if [[ "$tag" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]]; then return 0; fi
  # Anything unrecognised is treated as unpinned rather than waved
  # through — a new scheme should extend this script explicitly.
  return 1
}

# check_file <path> — inspect one file's FROM / image: lines.
check_file() {
  local file="$1"
  local lineno=0 line ref image tag rest
  while IFS= read -r line || [ -n "$line" ]; do
    lineno=$((lineno + 1))
    ref=""
    if [[ "$line" =~ ^[[:space:]]*FROM[[:space:]]+ ]]; then
      rest="${line#*FROM}"
      # FROM [--platform=<p>] <image> [AS <stage>]: first token that
      # is not a flag is the image reference.
      for token in $rest; do
        case "$token" in
          --*) continue ;;
          AS|as) break ;;
          *) ref="$token"; break ;;
        esac
      done
    elif [[ "$line" =~ ^[[:space:]]*image:[[:space:]]*[^[:space:]] ]]; then
      ref="${line#*image:}"
      ref="$(echo "$ref" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^["'\'']//' -e 's/["'\'']$//')"
    fi
    [ -n "$ref" ] || continue
    checked=$((checked + 1))
    # Review V2 6.6: a digest is mandatory. Split it off first so the
    # tag rules below see the bare tag; a missing or malformed digest
    # (not exactly 64 lowercase hex) fails even with a full tag.
    local digest=""
    if [[ "$ref" == *"@sha256:"* ]]; then
      digest="${ref##*@sha256:}"
      ref="${ref%%@sha256:*}"
    fi
    if [[ ! "$digest" =~ ^[0-9a-f]{64}$ ]]; then
      echo "UNPINNED (no valid @sha256 digest): $file:$lineno: $ref"
      fail=1
      continue
    fi
    image="${ref%%:*}"
    if [[ "$ref" == *":"* ]]; then tag="${ref##*:}"; else tag=""; fi
    # A registry port (localhost:5000/img) has no tag after the last
    # slash — only treat the part after the last ':' as a tag when it
    # follows the last '/'.
    if [[ "$ref" == *":"* ]] && [[ "${ref##*/}" != *":"* ]]; then tag=""; fi
    if ! is_pinned "$image" "$tag"; then
      echo "UNPINNED: $file:$lineno: $ref"
      fail=1
    fi
  done < "$file"
}

while IFS= read -r -d '' f; do
  check_file "$f"
done < <(find "$ROOT" \
  \( -name 'Dockerfile*' -o -name 'docker-compose*.yml' -o -name 'docker-compose*.yaml' \) \
  -not -path '*/node_modules/*' -not -path '*/.git/*' -print0 \
  ; find "$ROOT/.github/workflows" -name '*.yml' -print0 2>/dev/null)

if [ "$fail" -ne 0 ]; then
  echo "check-pinned-images: FAIL — $checked image reference(s) checked, unpinned tag(s) above" >&2
  exit 1
fi
echo "check-pinned-images: OK — $checked image reference(s) pinned"
