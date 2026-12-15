#!/usr/bin/env bash
# Prove the production API image can migrate and boot against an empty DB.
# Uses isolated, disposable Docker resources and simulated credentials only.
set -euo pipefail

IMAGE="${1:-kanso-relay-api:ci}"
SUFFIX="${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}-$$"
NETWORK="kanso-api-smoke-${SUFFIX}"
DATABASE="kanso-api-smoke-db-${SUFFIX}"
API="kanso-api-smoke-api-${SUFFIX}"
POSTGRES_IMAGE="postgres:16.16@sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a"

cleanup() {
  docker rm -f "$API" "$DATABASE" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$NETWORK" >/dev/null
docker run -d --name "$DATABASE" --network "$NETWORK" \
  -e POSTGRES_DB=kanso_relay_smoke \
  -e POSTGRES_USER=kanso_smoke \
  -e POSTGRES_PASSWORD=kanso_smoke_password \
  --health-cmd 'pg_isready -U kanso_smoke -d kanso_relay_smoke' \
  --health-interval 1s --health-timeout 2s --health-retries 30 \
  "$POSTGRES_IMAGE" >/dev/null

for _ in $(seq 1 30); do
  DB_STATUS="$(docker inspect --format '{{.State.Health.Status}}' "$DATABASE")"
  [[ "$DB_STATUS" == healthy ]] && break
  [[ "$DB_STATUS" == unhealthy ]] && {
    docker logs "$DATABASE"
    exit 1
  }
  sleep 1
done
[[ "${DB_STATUS:-}" == healthy ]] || {
  docker logs "$DATABASE"
  echo 'PostgreSQL did not become healthy' >&2
  exit 1
}

PUBLIC_TABLES="$(docker exec "$DATABASE" psql -U kanso_smoke -d kanso_relay_smoke \
  -tAc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public';" | tr -d '[:space:]')"
[[ "$PUBLIC_TABLES" == 0 ]] || {
  echo "Expected an empty database; found $PUBLIC_TABLES public tables" >&2
  exit 1
}

docker run -d --name "$API" --network "$NETWORK" \
  -e DATABASE_URL=postgres://kanso_smoke:kanso_smoke_password@"$DATABASE":5432/kanso_relay_smoke \
  -e PORT=3000 "$IMAGE" >/dev/null

HEALTH=''
for _ in $(seq 1 60); do
  if HEALTH="$(docker exec "$API" node -e \
    "fetch('http://127.0.0.1:3000/health').then(async r => { const b = await r.json(); if (!r.ok || b.status !== 'ok' || b.database !== 'ok') process.exit(1); console.log(JSON.stringify({ status: b.status, database: b.database })); }).catch(() => process.exit(1));" 2>/dev/null)"; then
    break
  fi
  [[ "$(docker inspect --format '{{.State.Running}}' "$API")" == true ]] || break
  sleep 1
done

[[ -n "$HEALTH" ]] || {
  docker logs "$API"
  echo 'API did not pass its health probe' >&2
  exit 1
}

MIGRATIONS="$(docker exec "$DATABASE" psql -U kanso_smoke -d kanso_relay_smoke \
  -tAc 'SELECT count(*) FROM migrations;' | tr -d '[:space:]')"
[[ "$MIGRATIONS" =~ ^[1-9][0-9]*$ ]] || {
  echo "Expected applied migrations; found '$MIGRATIONS'" >&2
  exit 1
}
docker logs "$API" 2>&1 | tail -n 30
echo "Container smoke passed: migrations=$MIGRATIONS health=$HEALTH"
