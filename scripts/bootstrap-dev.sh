#!/usr/bin/env bash
# KANSO Relay — dev environment bootstrap (M4).
#
# One command restores the local dev environment after a runtime
# restart (which has twice wiped pnpm and PostgreSQL from this
# machine): pnpm 9.15.4, PostgreSQL 16, the kanso_relay role +
# kanso_relay_dev / kanso_relay_test databases, and node_modules.
#
# Usage:
#   scripts/bootstrap-dev.sh            # check + install/fix everything
#   scripts/bootstrap-dev.sh --check    # only report what is missing,
#                                       # install nothing; exit 1 if
#                                       # anything is missing
#
# Idempotent: running it twice changes nothing the second time.
# Dev-only and safe: it never touches production, never drops a
# database, and never deletes data outside the dev/test databases it
# creates when missing. Existing databases are left untouched (only
# the role password is reset to the dev default when it has drifted,
# so the documented setup keeps working).
#
# Requirements: sudo (passwordless `sudo -n` is enough) for the
# apt install and the `postgres` superuser calls, and network access
# the first time PostgreSQL has to be (re)installed — afterwards the
# .deb files stay in the apt cache (/var/cache/apt/archives) and a
# reinstall works offline from cache.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

EXPECTED_PNPM="9.15.4"
PG_MAJOR="16"
DB_USER="kanso_relay"
DB_DEV="kanso_relay_dev"
DB_TEST="kanso_relay_test"
CHECK_ONLY=0
MISSING=0

if [[ "${1:-}" == "--check" ]]; then
  CHECK_ONLY=1
elif [[ -n "${1:-}" ]]; then
  echo "Usage: $0 [--check]" >&2
  exit 2
fi

# sudo is only needed when not already root; -n fails fast instead of
# prompting for a password in a non-interactive run.
if [[ "$(id -u)" -eq 0 ]]; then
  SUDO=""
else
  SUDO="sudo -n"
fi

log()  { printf '[bootstrap] %s\n' "$*"; }
ok()   { printf '[bootstrap] OK: %s\n' "$*"; }
warn() { printf '[bootstrap] WARN: %s\n' "$*" >&2; }
fail() { printf '[bootstrap] FAIL: %s\n' "$*" >&2; exit 1; }

# The dev database password: DATABASE_PASSWORD wins when set, otherwise
# the value in .env.example (repo root; apps/api/.env.example is also
# accepted as a fallback). The value is never printed or logged.
dev_password() {
  if [[ -n "${DATABASE_PASSWORD:-}" ]]; then
    printf '%s' "$DATABASE_PASSWORD"
    return 0
  fi
  local file=""
  if [[ -f "$ROOT/.env.example" ]]; then
    file="$ROOT/.env.example"
  elif [[ -f "$ROOT/apps/api/.env.example" ]]; then
    file="$ROOT/apps/api/.env.example"
  else
    return 1
  fi
  local value
  value="$(grep -E '^DATABASE_PASSWORD=' "$file" | head -n 1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  [[ -n "$value" ]] || return 1
  printf '%s' "$value"
}

# Escape a value for use as a SQL string literal.
sql_escape() { printf '%s' "${1//\'/\'\'}"; }

# --- 1. Node.js (checked only; never installed by this script) --------
check_node() {
  if ! command -v node >/dev/null 2>&1; then
    echo "MISSING: node is not on PATH (need >= 20; install Node 22 LTS first)"
    MISSING=1
    return 0
  fi
  local ver major
  ver="$(node --version | sed 's/^v//')"
  major="${ver%%.*}"
  if [[ "$major" -lt 20 ]]; then
    echo "MISSING: node $ver is too old (need >= 20)"
    MISSING=1
  else
    ok "node v$ver"
    if [[ "$major" != "22" ]]; then
      warn "node v$ver is not the documented 22 LTS (engines allow >= 20); continuing"
    fi
  fi
}

# --- 2. pnpm ------------------------------------------------------------
pnpm_version() {
  command -v pnpm >/dev/null 2>&1 || return 1
  pnpm --version 2>/dev/null
}

check_pnpm() {
  local ver
  if ver="$(pnpm_version)" && [[ "$ver" == "$EXPECTED_PNPM" ]]; then
    ok "pnpm $ver"
  elif [[ -n "${ver:-}" ]]; then
    echo "MISSING: pnpm $ver installed, need $EXPECTED_PNPM"
    MISSING=1
  else
    echo "MISSING: pnpm is not on PATH (need $EXPECTED_PNPM)"
    MISSING=1
  fi
}

ensure_pnpm() {
  local ver
  if ver="$(pnpm_version)" && [[ "$ver" == "$EXPECTED_PNPM" ]]; then
    ok "pnpm $ver (already installed)"
    return 0
  fi
  if [[ -n "${ver:-}" ]]; then
    log "pnpm $ver found, need $EXPECTED_PNPM — reinstalling"
  else
    log "pnpm not found — installing pnpm@$EXPECTED_PNPM"
  fi
  # pnpm on this machine lives in the npm global prefix
  # (/usr/lib/node_modules); `npm install -g` is the install path that
  # put it there. corepack is not shipped with the Node build on this
  # machine, so it is only a fallback.
  if command -v npm >/dev/null 2>&1; then
    if npm install -g "pnpm@$EXPECTED_PNPM" >/dev/null 2>&1; then
      log "installed pnpm via npm -g"
    elif [[ -n "$SUDO" ]] && $SUDO npm install -g "pnpm@$EXPECTED_PNPM" >/dev/null 2>&1; then
      log "installed pnpm via sudo npm -g"
    else
      warn "npm -g install failed; trying corepack"
    fi
  fi
  if ! ver="$(pnpm_version)" || [[ "$ver" != "$EXPECTED_PNPM" ]]; then
    if command -v corepack >/dev/null 2>&1; then
      corepack enable >/dev/null 2>&1 || true
      corepack prepare "pnpm@$EXPECTED_PNPM" --activate >/dev/null 2>&1 || true
    fi
  fi
  if ver="$(pnpm_version)" && [[ "$ver" == "$EXPECTED_PNPM" ]]; then
    ok "pnpm $ver"
  else
    fail "could not install pnpm $EXPECTED_PNPM (got: ${ver:-none}). Install it manually: npm install -g pnpm@$EXPECTED_PNPM"
  fi
}

# --- 3. PostgreSQL 16 ----------------------------------------------------
check_postgres() {
  if ! command -v pg_lsclusters >/dev/null 2>&1 && ! dpkg -s "postgresql-$PG_MAJOR" >/dev/null 2>&1; then
    echo "MISSING: PostgreSQL $PG_MAJOR is not installed"
    MISSING=1
    return 0
  fi
  if pg_lsclusters 2>/dev/null | grep -qE "^$PG_MAJOR[[:space:]]+main[[:space:]]+[0-9]+[[:space:]]+online"; then
    ok "PostgreSQL $PG_MAJOR cluster 'main' is online"
  elif pg_lsclusters 2>/dev/null | grep -qE "^$PG_MAJOR[[:space:]]+main"; then
    echo "MISSING: PostgreSQL $PG_MAJOR cluster 'main' exists but is not online"
    MISSING=1
  else
    echo "MISSING: PostgreSQL $PG_MAJOR cluster 'main' does not exist"
    MISSING=1
  fi
}

ensure_postgres() {
  if ! command -v pg_lsclusters >/dev/null 2>&1 && ! dpkg -s "postgresql-$PG_MAJOR" >/dev/null 2>&1; then
    log "PostgreSQL $PG_MAJOR not installed — installing via apt (uses the apt cache when present)"
    if ! $SUDO apt-get install -y --no-install-recommends "postgresql-$PG_MAJOR" "postgresql-client-$PG_MAJOR" >/dev/null 2>&1; then
      log "first apt install failed — refreshing package lists and retrying once"
      $SUDO apt-get update >/dev/null 2>&1 || true
      $SUDO apt-get install -y --no-install-recommends "postgresql-$PG_MAJOR" "postgresql-client-$PG_MAJOR" \
        || fail "apt install of postgresql-$PG_MAJOR failed"
    fi
    ok "PostgreSQL $PG_MAJOR installed"
  fi
  if ! pg_lsclusters 2>/dev/null | grep -qE "^$PG_MAJOR[[:space:]]+main"; then
    log "no $PG_MAJOR/main cluster — creating it"
    $SUDO pg_createcluster "$PG_MAJOR" main --start \
      || fail "pg_createcluster $PG_MAJOR main failed"
  elif ! pg_lsclusters 2>/dev/null | grep -qE "^$PG_MAJOR[[:space:]]+main[[:space:]]+[0-9]+[[:space:]]+online"; then
    log "cluster $PG_MAJOR/main is down — starting it"
    if ! $SUDO pg_ctlcluster "$PG_MAJOR" main start 2>/dev/null; then
      $SUDO service postgresql start \
        || fail "could not start PostgreSQL cluster $PG_MAJOR/main"
    fi
  fi
  local i
  for i in $(seq 1 30); do
    if pg_isready -h localhost -p 5432 -q 2>/dev/null; then
      ok "PostgreSQL $PG_MAJOR cluster 'main' is online (localhost:5432)"
      return 0
    fi
    sleep 1
  done
  fail "PostgreSQL did not become ready on localhost:5432 within 30 s"
}

# --- 4. Role + dev/test databases -----------------------------------------
# Runs psql as the postgres superuser (local peer auth).
# Note: `$SUDO -u postgres psql` cannot be used here — when already
# root $SUDO is empty and `-u` would become the command itself.
psql_super() {
  if [[ "$(id -u)" -eq 0 ]]; then
    runuser -u postgres -- psql -v ON_ERROR_STOP=1 -tAc "$1"
  else
    sudo -n -u postgres psql -v ON_ERROR_STOP=1 -tAc "$1"
  fi
}

check_db() {
  local out
  if ! out="$(psql_super "SELECT 1 FROM pg_roles WHERE rolname = '$DB_USER';" 2>/dev/null)"; then
    echo "MISSING: cannot query PostgreSQL as user 'postgres' (need sudo for -u postgres)"
    MISSING=1
    return 0
  fi
  if [[ "$out" == "1" ]]; then
    ok "role $DB_USER exists"
  else
    echo "MISSING: role $DB_USER does not exist"
    MISSING=1
  fi
  for db in "$DB_DEV" "$DB_TEST"; do
    if [[ "$(psql_super "SELECT 1 FROM pg_database WHERE datname = '$db';")" == "1" ]]; then
      ok "database $db exists"
    else
      echo "MISSING: database $db does not exist"
      MISSING=1
    fi
  done
}

ensure_db() {
  local password esc_password
  if ! password="$(dev_password)"; then
    fail "cannot determine the dev database password: set DATABASE_PASSWORD or keep DATABASE_PASSWORD in .env.example"
  fi
  esc_password="$(sql_escape "$password")"
  if [[ "$(psql_super "SELECT 1 FROM pg_roles WHERE rolname = '$DB_USER';")" == "1" ]]; then
    log "role $DB_USER exists — resetting its password to the dev default and ensuring CREATEDB (fixes password drift)"
    psql_super "ALTER ROLE $DB_USER WITH LOGIN CREATEDB PASSWORD '$esc_password';" >/dev/null
    ok "role $DB_USER (password reset to dev default, CREATEDB)"
  else
    log "creating role $DB_USER"
    psql_super "CREATE ROLE $DB_USER WITH LOGIN CREATEDB PASSWORD '$esc_password';" >/dev/null
    ok "role $DB_USER created"
  fi
  local db
  for db in "$DB_DEV" "$DB_TEST"; do
    if [[ "$(psql_super "SELECT 1 FROM pg_database WHERE datname = '$db';")" == "1" ]]; then
      log "database $db already exists — leaving its data untouched"
    else
      psql_super "CREATE DATABASE $db OWNER $DB_USER;" >/dev/null
      ok "database $db created (owner $DB_USER)"
    fi
    psql_super "GRANT ALL PRIVILEGES ON DATABASE $db TO $DB_USER;" >/dev/null
  done
  # Verify the documented login actually works over TCP.
  if PGPASSWORD="$password" psql -h localhost -U "$DB_USER" -d "$DB_DEV" -tAc "SELECT 1;" 2>/dev/null | grep -q "1"; then
    ok "login as $DB_USER to $DB_DEV over TCP works"
  else
    fail "login as $DB_USER to $DB_DEV over TCP failed — check pg_hba.conf / the role password"
  fi
}

# --- 5. Dependencies -------------------------------------------------------
check_node_modules() {
  if [[ -d "$ROOT/node_modules" ]]; then
    ok "node_modules present"
  else
    echo "MISSING: node_modules is missing (run without --check to restore it)"
    MISSING=1
  fi
}

ensure_node_modules() {
  log "installing dependencies (pnpm install --frozen-lockfile)"
  # Known quirk on this VM (overlay FS, also recorded in CHANGELOG.md
  # under M2): `pnpm install` can fail at the very end with
  # `EPERM: chown .../node_modules/.modules.yaml.<pid>` — after the
  # packages have already been linked. The links are in place, so that
  # specific trailing failure is not a real install failure, provided
  # the smoke check below proves the tree is usable. Any other failure
  # still aborts the script.
  local tmp_log
  tmp_log="$(mktemp)"
  if pnpm install --frozen-lockfile >"$tmp_log" 2>&1; then
    cat "$tmp_log"
    rm -f "$tmp_log"
    ok "dependencies installed"
    return 0
  fi
  cat "$tmp_log"
  if grep -q "EPERM.*chown.*\.modules\.yaml" "$tmp_log" && smoke_node_modules; then
    rm -f "$tmp_log"
    warn "pnpm install ended with the known trailing chown failure (EPERM, overlay FS quirk) — dependencies are linked and the smoke check passed, continuing"
    ok "dependencies installed (trailing chown ignored after smoke check)"
    return 0
  fi
  rm -f "$tmp_log"
  fail "pnpm install --frozen-lockfile failed"
}

# Verifies the installed tree is actually usable after a pnpm install
# that ended in the known trailing-chown EPERM: express must resolve
# from the API workspace (it is a direct dependency since M4) and
# @nestjs/core must resolve alongside it.
smoke_node_modules() {
  node -e "require.resolve('express', { paths: ['$ROOT/apps/api'] }); require.resolve('@nestjs/core', { paths: ['$ROOT/apps/api'] })" >/dev/null 2>&1
}

# --- Main ------------------------------------------------------------------
log "KANSO Relay dev bootstrap — root: $ROOT"
if [[ "$CHECK_ONLY" -eq 1 ]]; then
  log "check-only mode: nothing will be installed or changed"
  check_node
  check_pnpm
  check_postgres
  check_db
  check_node_modules
  if [[ "$MISSING" -eq 1 ]]; then
    echo "---"
    echo "bootstrap --check: environment INCOMPLETE (see MISSING lines above)"
    exit 1
  fi
  echo "---"
  echo "bootstrap --check: environment COMPLETE"
  exit 0
fi

check_node
[[ "$MISSING" -eq 1 ]] && fail "node is missing or too old — install Node >= 20 (22 LTS) first; this script does not install Node"
ensure_pnpm
ensure_postgres
ensure_db
ensure_node_modules

echo "---"
ok "dev environment ready"
echo "  node:      $(node --version)"
echo "  pnpm:      $(pnpm --version)"
echo "  postgres:  $(pg_lsclusters 2>/dev/null | grep -E "^$PG_MAJOR[[:space:]]+main" | awk '{print $1" "$2" port "$3" "$4}')"
echo "  databases: $DB_DEV, $DB_TEST (owner $DB_USER)"
echo "Next: pnpm test   (unit)   |   pnpm test:e2e   (needs DATABASE_URL, see docs/deployment/bootstrap.md)"
