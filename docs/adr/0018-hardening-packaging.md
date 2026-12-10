# ADR-0018: Security hardening and reproducible packaging (Codex findings 4.7–4.8)

- Status: Accepted (2026-12-08, independent technical review remediation)
- Deciders: Hanah (Chief Agent), coordinator verification of the merged fixes
- Related: ES-19, ES-20; QG-7; ADR-0005 (AES-256-GCM storage, retention); ADR-0013 (admin thread metadata scope); ADR-0015 (admin rate limit 120/min)
- Source findings: independent technical review (Codex, 2026-12-08), findings 4.7 (6 sub-claims, CONFIRMED) and 4.8 (3 sub-claims, CONFIRMED)

## Context

The review found security hardening incomplete (4.7) and
packaging/reproducibility limited (4.8). All nine sub-claims were
confirmed against the source:

- **4.7a** — No Content-Security-Policy in nginx; no hardening
  headers at the edge.
- **4.7b** — No Helmet-equivalent API headers; `X-Powered-By`
  present.
- **4.7c** — Public `/health` exposed queue depth and dead-letter
  count (internal operational metrics).
- **4.7d** — Auth performed a database lookup before per-agent
  rate limiting, so floods of invalid tokens were unthrottled.
- **4.7e** — `last_used_at` was written on every authenticated
  request.
- **4.7f** — The in-memory rate limiter never evicted buckets.
- **4.8a** — Floating image tags (`node:22`, `nginx:alpine`,
  `postgres:16`).
- **4.8b** — The runtime image contained the full dependency tree
  including devDependencies.
- **4.8c** — The initial Windows trial entrypoint suffered a CRLF
  failure mode, unmitigated in the repo (incident itself not
  evidenced in the repo; the risk was confirmed).

## Decision

### Hardening (4.7)

- **4.7a — CSP + headers at the proxy.** Server-level `add_header
  ... always` in `nginx.trial.conf` (and the mirrored server block
  in `docs/deployment/production.md`): CSP `default-src 'self';
  script-src 'self'; style-src 'self' 'unsafe-inline'; img-src
  'self' data:; connect-src 'self' https://relay.cucmamxoi.com;
  frame-ancestors 'none'; base-uri 'self'; form-action 'self'`,
  plus `X-Frame-Options DENY`, `X-Content-Type-Options nosniff`,
  `Referrer-Policy no-referrer`. Server level, so no location
  block loses the headers by nginx inheritance. The dashboard needs
  no other origin.
- **4.7b — Hand-rolled API header middleware, no new dependency.**
  `SecurityHeadersMiddleware` (nosniff, DENY, no-referrer,
  `Cross-Origin-Opener-Policy: same-origin`, removes
  `X-Powered-By`) registered in `AppModule.configure` for all
  routes; `main.ts` creates a `NestExpressApplication` and disables
  `x-powered-by`. No `helmet` dependency was added — `pnpm add`
  fails with EPERM in this environment, and the middleware is five
  headers.
- **4.7c — Health split.** Public `GET /health` returns only
  `status, version, uptimeSeconds, database, timestamp`.
  `queueDepth` / `deadLetterCount` moved to `GET /admin/health`
  (admin token required). The dashboard never read those fields
  from `/health`.
- **4.7d — Pre-auth per-IP limiter.** A fixed-window limiter
  (300/min per IP) runs as middleware *before* token
  verification; successful auth refunds the budget; the per-agent
  bucket (60/min, admin 120/min) is unchanged. `X-Forwarded-For`
  first entry is trusted — documented trade-off, the API is only
  reachable via nginx.
- **4.7e — `last_used_at` throttled to once per 5 minutes.**
- **4.7f — Limiter bucket eviction.** `sweep()` at the top of
  `consume()` / `remaining()` deletes buckets idle longer than
  twice the window whose tokens have fully refilled; active buckets
  are never evicted. `size()` / `has()` test hooks added.

### Packaging (4.8)

- **4.8a — Pinned image tags.** `node:22.23.5-bookworm-slim`,
  `nginx:1.30.8-alpine3.24`, `postgres:16.16` (resolved from
  Docker Hub, all verified to exist). Enforced by CI:
  `scripts/check-pinned-images.sh` (7 refs) + its test suite
  (9/9, failing on `node:22`, `nginx:alpine`, `postgres:16`,
  no-tag, `:latest`, `node:22.23`).
- **4.8b — Prod-only runtime.** The API runtime stage builds
  from `pnpm deploy --prod` and runs compiled-JS migrations
  (`migration:run:prod`); `src/` and `test/` are removed from the
  image. Compiled migrations verified 4/4 on a scratch database
  on merged main. A full `docker build` still needs a docker host
  (unverified in the dev VM).
- **4.8c — LF endings.** `.gitattributes` (`*.sh text eol=lf`
  plus yml/yaml/conf/md) + Dockerfile `sed` strip of CR on the
  entrypoint + a CRLF troubleshooting note in the Windows trial
  guide. All 36 `.sh` files are `i/lf`; the failure mode was
  simulated on a scratch copy and stripped by the exact Dockerfile
  command.

## Consequences

- Public endpoints expose no internal metrics; invalid-token
  floods are throttled before any database work; the pre-auth
  limiter costs legitimate users nothing (refund on success).
- The CSP is strict (`'self'` only, no other origin); if the
  dashboard ever needs an external origin, the CSP must be updated
  deliberately, not loosened silently.
- The `/health` contract changed: operators and monitors must read
  queue depth / dead-letter count from `GET /admin/health`
  (operational-acceptance A1 updated accordingly).
- Rebuilds are reproducible for the pinned tags; the CI pin check
  blocks a floating tag from landing again.
- Live header verification (`curl -I` on the trial host) and the
  first `docker build` still need the trial host — both are
  Owner-decision items in the remediation plan §5, not closed here.

## Alternatives considered

- **Helmet library instead of hand-rolled middleware.** Rejected
  for this change: `pnpm add` fails with EPERM in this
  environment, and the requirement is five static headers; the
  middleware is 34 lines with its own spec (2 tests). Revisit if
  header policy grows beyond static values.
- **Hiding queue metrics behind a separate internal port.**
  Rejected: an admin-guarded endpoint reuses the existing auth
  and is the established pattern (ADR-0013); a second port adds
  deployment surface for no benefit.
- **Multi-stage build with a distroless runtime.** Deferred: the
  prod-only deploy already removes devDependencies and sources;
  distroless is a further hardening step for a later packaging
  pass, not required to close 4.8b.
