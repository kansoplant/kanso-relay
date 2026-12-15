# KANSO Relay API — production image for the Windows trial host.
# Multi-stage: build with pnpm, then a slim runtime that runs migrations
# (via the entrypoint) and `node dist/main.js`.
# See docs/deployment/production.md §3 (container path) and
# docker-compose.trial.yml. NOT used by the dev compose file.
# syntax=docker/dockerfile:1

# Pinned 2026-12-08 (CODE-REVIEW-REMEDIATION-2026-12-08, finding 4.8a):
# node 22.23.5 is the current Node 22 patch on Docker Hub
# (https://hub.docker.com/_/node). bookworm-slim keeps the runtime
# small. Never use a floating tag (node:22, latest) here — enforced by
# scripts/check-pinned-images.sh (CI).
FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.15.4 --activate
# Copy the complete workspace before installing. This preserves pnpm's
# workspace-local links on BuildKit/Windows contexts; .dockerignore also
# excludes stale incremental compiler metadata from the clean image build.
COPY . .
# Defence in depth: a stale incremental cache can make TypeScript trust
# outputs that Nest has just deleted, producing an image with declarations
# but no runtime JavaScript. The Docker context excludes these recursively;
# remove any that survive a future ignore-rule regression before installing.
RUN find . -name '*.tsbuildinfo' -type f -delete
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @kanso-relay/shared build \
 && pnpm --filter @kanso-relay/api build \
 && pnpm --filter @kanso-relay/api deploy --prod /deploy

FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS runtime
WORKDIR /app
# Prod-only runtime (finding 4.8b): /deploy is the `pnpm deploy --prod`
# output — the API package with production dependencies only. No
# devDependencies (typescript, ts-node, jest, @nestjs/cli) and no copy
# of the build stage's whole node_modules. Migrations run from compiled
# JS with the plain `typeorm` binary (see docker-entrypoint.sh); no
# ts-node is needed at runtime.
COPY --from=build /deploy ./
# Ship no TS sources or specs in the runtime image.
RUN rm -rf src test
COPY apps/api/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
# CRLF hardening (finding 4.8c): a checkout with CRLF line endings
# (Windows Git with core.autocrlf=true) would make bash fail on the
# entrypoint (`/bin/bash^M: bad interpreter`). Strip any CR and keep
# the file executable. .gitattributes pins LF for *.sh at the source;
# this is the defence in depth.
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh && chmod +x /usr/local/bin/docker-entrypoint.sh
ENV NODE_ENV=production
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
