#!/usr/bin/env bash
# Test for scripts/check-pinned-images.sh — fixture dirs + the real repo.
# No network, no Docker. Run: bash scripts/check-pinned-images.test.sh
# Exit 0 = all cases pass; non-zero = at least one case failed.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SCRIPT_DIR/check-pinned-images.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

pass=0
fail=0
check() { # check <name> <expected-exit> <command...>
  local name="$1" want="$2"; shift 2
  local got=0
  "$@" >/dev/null 2>&1 || got=$?
  if [ "$got" -eq "$want" ]; then
    echo "PASS: $name"; pass=$((pass + 1))
  else
    echo "FAIL: $name (want exit $want, got $got)"; fail=$((fail + 1))
  fi
}

mkfixture() { # mkfixture <dir> — one Dockerfile + one Compose file
  mkdir -p "$1"
  cat > "$1/Dockerfile" <<'EOF'
FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build
FROM nginx:1.30.8-alpine3.24@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3 AS runtime
EOF
  cat > "$1/docker-compose.yml" <<'EOF'
services:
  postgres:
    image: postgres:16.16@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a
EOF
}

# 1. All pinned -> exit 0.
mkfixture "$TMP/pinned"
check "pinned fixtures pass" 0 bash "$SCRIPT" --root "$TMP/pinned"

# 2. FROM node:22 (bare major, trailing AS hides it from a raw grep).
mkfixture "$TMP/node-major"
sed -i 's/node:22.23.5-bookworm-slim/node:22/' "$TMP/node-major/Dockerfile"
check "FROM node:22 fails" 1 bash "$SCRIPT" --root "$TMP/node-major"

# 3. FROM nginx:alpine (bare variant).
mkfixture "$TMP/nginx-alpine"
sed -i 's/nginx:1.30.8-alpine3.24/nginx:alpine/' "$TMP/nginx-alpine/Dockerfile"
check "FROM nginx:alpine fails" 1 bash "$SCRIPT" --root "$TMP/nginx-alpine"

# 4. image: postgres:16 (bare major).
mkfixture "$TMP/pg-major"
sed -i 's/postgres:16.16/postgres:16/' "$TMP/pg-major/docker-compose.yml"
check "image postgres:16 fails" 1 bash "$SCRIPT" --root "$TMP/pg-major"

# 5. image: postgres (implicit latest, no tag at all).
mkfixture "$TMP/pg-notag"
sed -i 's|postgres:16.16@sha256:[0-9a-f]*|postgres|' "$TMP/pg-notag/docker-compose.yml"
check "image postgres (no tag) fails" 1 bash "$SCRIPT" --root "$TMP/pg-notag"

# 6. image: nginx:latest.
mkfixture "$TMP/latest"
sed -i 's/nginx:1.30.8-alpine3.24/nginx:latest/' "$TMP/latest/Dockerfile"
check "FROM nginx:latest fails" 1 bash "$SCRIPT" --root "$TMP/latest"

# 7. node:22.23 (bare minor) fails — only postgres may use major.minor.
mkfixture "$TMP/node-minor"
sed -i 's/node:22.23.5-bookworm-slim/node:22.23/' "$TMP/node-minor/Dockerfile"
check "FROM node:22.23 fails" 1 bash "$SCRIPT" --root "$TMP/node-minor"

# 8. Digest without a version tag fails (pin is tag@digest, Review V2 6.6).
mkfixture "$TMP/digest-notag"
sed -i 's|nginx:1.30.8-alpine3.24@|nginx@|' "$TMP/digest-notag/Dockerfile"
check "digest without tag fails" 1 bash "$SCRIPT" --root "$TMP/digest-notag"

# 9. Exact version tag WITHOUT digest fails (tag is mutable, 6.6).
mkfixture "$TMP/tag-only"
sed -i 's|@sha256:[0-9a-f]*||' "$TMP/tag-only/Dockerfile"
check "exact tag without digest fails" 1 bash "$SCRIPT" --root "$TMP/tag-only"

# 10. Malformed digest (too short) fails.
mkfixture "$TMP/bad-digest"
sed -i 's|@sha256:[0-9a-f]*|@sha256:abc123|' "$TMP/bad-digest/docker-compose.yml"
check "malformed digest fails" 1 bash "$SCRIPT" --root "$TMP/bad-digest"

# 11. The real repo (all images pinned tag@digest, 6.6) passes.
check "real repo passes" 0 bash "$SCRIPT" --root "$SCRIPT_DIR/.."

echo "check-pinned-images.test: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
