# KANSO Relay web dashboard — production image for the Windows trial host.
# Multi-stage: build the static dashboard with pnpm, then serve it from
# nginx. The API is reached through the nginx proxy in nginx.trial.conf,
# so the dashboard only needs VITE_API_URL at build time.
# See docs/deployment/production.md §3 (container path) and
# docker-compose.trial.yml. NOT used by the dev compose file.
# syntax=docker/dockerfile:1

# Pinned 2026-12-08 (CODE-REVIEW-REMEDIATION-2026-12-08, finding 4.8a):
# node 22.23.5 is the current Node 22 patch on Docker Hub
# (https://hub.docker.com/_/node). Never use a floating tag
# (node:22, latest) here — enforced by scripts/check-pinned-images.sh (CI).
FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS build
WORKDIR /app
ARG VITE_API_URL
ENV VITE_API_URL=${VITE_API_URL}
RUN corepack enable && corepack prepare pnpm@9.15.4 --activate
# Install dependencies first (cached unless manifests change).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @kanso-relay/shared build \
 && pnpm --filter @kanso-relay/web build

# Pinned 2026-12-08 (finding 4.8a): nginx 1.30.8 is the current
# **stable**-branch patch on Docker Hub (https://hub.docker.com/_/nginx);
# mainline is 1.31.10. Both carry the November 2026 CVE fixes; stable
# was chosen for the trial/prod dashboard. The previous `nginx:alpine`
# floated on mainline. `alpine3.24` pins the Alpine base too.
FROM nginx:1.30.8-alpine3.24@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3 AS runtime
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.trial.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
