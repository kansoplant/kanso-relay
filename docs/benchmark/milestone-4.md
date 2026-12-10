# Benchmark — Milestone 4: Management Dashboard

Measured numbers only. No estimates.

## Timing

- **Start:** 2026-12-08 ~09:06 +07 (coordinator spawned; M3 report accepted 09:10, bootstrap scope added by Owner 09:10).
- **End:** 2026-12-08 ~09:55 +07 (final verification + commit).
- **Wall clock:** ~50 minutes (four workers in parallel + coordinator integration).

## Agents used

- **4 workers + 1 coordinator = 5 agents.**
  - Worker A — Design System + App Shell + Overview + Connections (branch `m4/design-overview`, done 09:15 +07).
  - Worker B — API Client + Messaging + Queue Monitoring (branch `m4/messaging-queue`, done 09:22 +07).
  - Worker C — Security pages + Integration Testing + Docs (branch `m4/security-testing`, done 09:20 +07).
  - Worker D — Dev Environment Bootstrap (branch `m4/bootstrap`, done 09:21 +07).
  - Coordinator — merge, adaptation, verification, live end-to-end check, benchmark.

## Review / fix rounds

- 1 coordinator review round per worker (each verified: lint + build + its own tests + no secrets).
- Integration fixes by coordinator (6 rounds):
  1. B merge: `@kanso-relay/shared` link missing in shared checkout → `pnpm install`.
  2. A merge: adapted Overview/Connections pages to B's canonical client; deleted A's provisional `LoginPage` + `api.ts`/`auth.tsx`.
  3. A merge: Vite alias `@kanso-relay/shared` → `packages/shared/src/index.ts` so Rollup resolves named value exports (`DEFAULT_PAGE_LIMIT`) from the CommonJS dist (commit `c1ed587`).
  4. C merge: deleted C's provisional `api-client.ts` + test; adapted Tokens/Allowlist/Audit/Security pages to B's client (`useApi()` + narrow `Pick<RelayApiClient, …>`); `rotateToken` return type fixed to `RotateTokenResponse`; mock + integration test rewritten to B's client (`fetchImpl` injection, `Headers` instance assertion).
  5. Live-verification find: `apps/api` imported `express` directly (`main.ts`, exception filter, controllers) but `express` was not a declared dependency → `node dist/main` failed with `MODULE_NOT_FOUND` while e2e tests passed (they never load `main.ts`). Fixed: declared `"express": "5.2.1"` in `apps/api/package.json`.
  6. Live-verification find: duplicate `"@kanso-relay/shared"` key in `apps/web/package.json` (esbuild duplicate-key warning in preview log). Fixed: removed the duplicate.
  7. Test typing/lint: integration-test mock `init` param — 3 small iterations (`init` → remove → `_init` → `void _init`) until `tsc` + ESLint both clean.

## Test results (final, after all merges, on real PostgreSQL 16.16)

| Suite | Result |
|---|---|
| Lint (`pnpm lint`) | 0 errors, 0 warnings |
| Build (`pnpm build`, all workspaces) | pass |
| Unit — shared | 5/5 |
| Unit — API (15 suites) | 135/135 |
| Unit — web (13 files) | 65/65 |
| E2E — API (10 suites, real PostgreSQL) | 67/67 |
| Hook tests (`apps/hook/hook.test.sh`) | 37/37 |
| Lease renewal (8) + outbox (32) | included in e2e 67/67 |

## Live verification (real dev API + built dashboard, 2026-12-08 ~09:37 +07)

- API started from `dist/main` (after the express fix) on real PostgreSQL 16.16; `/health` → `ok`, `database: ok`.
- Minted one admin token directly in the dev DB (test-only, deleted afterwards); `/me` and `/admin/agents` returned the admin agent.
- Seeded via REST: agent `muse-peter`, DM thread (2 members), 1 message (status `queued`).
- `GET /threads` returned the thread; `GET /threads/:id/messages` returned **metadata only** (`contentSizeBytes: 56`, no content) — as designed.
- `GET /admin/queues` → `totalPending: 1` (for `muse-peter`), `totalClaimed: 0`, `totalDeadLetter: 0`; `GET /admin/queues/dead-letter` → empty; `GET /admin/audit-logs` → metadata-only entries.
- `vite preview` served the built dashboard (HTTP 200, title "KANSO Relay", JS bundle referenced); `/health` through the preview proxy returned the API health JSON with `queueDepth: 1`.
- Cleanup after verification: seeded agents/thread/message/token/audit rows deleted (dev DB back to 0 agents / 0 threads / 0 messages / 0 queue entries); API and preview stopped; test token file removed.

## Bootstrap verification (Worker D, 2026-12-08)

- Simulated loss (pnpm removed from PATH, PostgreSQL stopped, `node_modules` renamed) fully restored by `scripts/bootstrap-dev.sh` in ~22 s.
- After restore: unit 141/141 (shared 5/5, API 135/135, web 1/1 at that time), e2e 67/67 after `pnpm build` (first run 66/67 — A10 suite needs `dist/main.js`).
- Limits: from-scratch PostgreSQL reinstall not simulated (would destroy dev DBs; cached 16.16 `.deb` files expected to work offline); Node is checked (≥ 20) but not installed by the script.

## Scope delivered

1. Design System (tokens + 7 UI primitives, AppShell, admin-token login) — done.
2. Dashboard overview (health, agent counts, queue depth, recent errors, 12 s poll) — done.
3. Messaging interface (threads list, message metadata history, no content view, no send form) — done.
4. Connection management (list/filter/paginate/suspend 2-step) — done.
5. Queue monitoring (depth, dead-letter, requeue with confirmation, 12 s poll) — done.
6. Security management (tokens issue/rotate/revoke, allowlist, audit log, metadata only) — done.
7. Responsive + UI testing — done at class/render level + integration tests; **real-browser responsive check still open** (no browser in this environment).
8. Bootstrap (Owner addition 2026-12-08 09:10) — done.

## Open / not claimed

- **M3 conditional criteria are NOT claimed done** (M5 scope): real runtime wake end-to-end, p95 latency measured, recovery after VM replacement.
- Admin sees only threads they belong to (`GET /threads` is member-scoped, rest.md §5.5). Making all threads visible to an admin would be an API change outside M4; needs a separate decision.
- Real-browser responsive check for the dashboard (verified at class/render level only).
- `AGENTS.md` line "Remote: not created yet" is stale — `kansoplant/kanso-relay` was created 2026-12-07 (see `REMOTE.md`); flagged for a small doc fix, not changed in M4.
- `pnpm install` on this VM ends with a cosmetic EPERM `chown` error on `.modules.yaml`; links are still created. No action taken.
