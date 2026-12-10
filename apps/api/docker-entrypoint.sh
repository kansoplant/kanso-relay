#!/bin/bash
# KANSO Relay API — container entrypoint (Windows trial).
# Compose waits for postgres to be healthy (depends_on service_healthy)
# before starting this container; this script only runs the migrations
# and then starts the API. Migrations read DATABASE_URL from the
# environment (see apps/api/src/database/data-source.ts).
# Never print DATABASE_URL, MASTER_KEY or any secret to the log.
#
# Runtime layout: this image is the `pnpm deploy --prod` output, so
# the working directory IS the api package — compiled code lives in
# ./dist and production dependencies in ./node_modules. Migrations run
# from compiled JS with the plain `typeorm` binary: no ts-node in the
# runtime image (finding 4.8b). The same command is available as
# `migration:run:prod` / `migration:revert:prod` in package.json for
# host-side use; `migration:run` (ts-node, TS source) is dev/host only.
set -euo pipefail

echo "Running database migrations..."
/app/node_modules/.bin/typeorm -d /app/dist/database/data-source.js migration:run

echo "Starting KANSO Relay API..."
exec node /app/dist/main.js
