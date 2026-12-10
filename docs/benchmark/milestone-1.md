# Benchmark — Milestone 1 (Foundation)

Measured numbers only. No estimates. Times are Asia/Bangkok (+07).

## Timeline

| Event | Time (+07) |
|---|---|
| M1 task assigned to coordinator | 2026-12-07 21:08 |
| Local repo created (`git init -b main`) | 2026-12-07 21:09 |
| 3 workers spawned in parallel (A: docs/spec/ADR, B: schema/API, C: scaffold/CI) | 2026-12-07 21:11 |
| Worker A completed | 2026-12-07 21:18 |
| Worker B completed | 2026-12-07 21:19 |
| Worker C completed | 2026-12-07 21:22 |
| Coordinator verification + fixes + commits finished | 2026-12-07 21:40 |

- Total M1 wall time: ~32 minutes (21:08–21:40).
- Longest worker span: ~11 minutes (21:11–21:22).
- Coordinator verification/fix/commit span: ~18 minutes (21:22–21:40).

## Agents used

- 3 worker sub-agents (depth 2), all in parallel, no dependencies between them.
- 1 coordinator sub-agent (depth 1) — delegation, verification, fixes, commits, benchmark.
- Total: 4 agents. No re-dispatch of any worker was needed.

## Review / fix rounds

- Coordinator review rounds: 1 (after all 3 workers completed).
- Fix items found by coordinator verification (not by worker reports): 4
  1. Hook location mismatch — docs (5 files) said `apps/hook/`, scaffold had
     `agents/hook/`; unified to `apps/hook/` (1 move + path updates).
  2. Migration CLI could not run — 3 attempts to fix:
     - ESM directory import (`./entities` barrel) rejected by ts-node under
       `"type": "module"`;
     - explicit file imports then failed on missing `.js` extension;
     - fixed by `typeorm-ts-node-commonjs` + single-export data source
       (the first version had both a named and a default export, which the
       CLI rejects).
  3. Shared package had a placeholder echo test — replaced with 5 real
     tests (Node built-in runner); 2 more fix attempts (ESLint
     `no-require-imports` on `require()`, `node --test <dir>` not scanning
     on this Node build).
  4. Build artifacts (`*.tsbuildinfo`, emitted `vite.config.js` /
     `vitest.config.js` + `.d.ts`) were committed once by mistake — removed
     from the commit and added to `.gitignore` (root cause: the
     `.gitignore` append in the same shell command never ran because an
     earlier `sed` in the `&&` chain had failed).
- Worker B's transient blocker (pnpm install failing at esbuild
  postinstall, then an execution-risk check) resolved itself: `pnpm
  install --frozen-lockfile` passes on the same machine now.

## Test results (coordinator ran these, not worker-reported)

All run on this machine (Node 24.22.1, pnpm 9.15.4, PostgreSQL 16.15
installed locally via apt for verification; no Docker on this machine).

| Check | Result |
|---|---|
| `pnpm install --frozen-lockfile` | pass |
| `pnpm lint` (ESLint 9, all workspaces) | pass — 0 errors, 0 warnings |
| `pnpm typecheck` (shared + api + web) | pass |
| `pnpm build` (shared + api + web) | pass — 0 errors |
| Unit tests: `@kanso-relay/shared` | 5/5 pass |
| Unit tests: `@kanso-relay/api` (Jest) | 1/1 pass |
| Unit tests: `@kanso-relay/web` (Vitest) | 1/1 pass |
| **Unit total** | **7/7 pass** |
| E2E: `pnpm test:int` (api `/health`, real PostgreSQL) | 1/1 pass |
| Hook: `bash apps/hook/hook.test.sh` | 15/15 pass |
| Migration on scratch DB `kanso_relay_test` | up → revert → up all succeed; `migration:show` reports `[X] Init20261207210000`; 8 tables + `migrations` table created |
| Secret scan (`grep` for keys/tokens/passwords in tracked files) | clean; no `.env` file in repo |

## Locked versions (from `pnpm-lock.yaml`)

NestJS 11.2.12, TypeORM 0.3.31, pg 8.23.1, TypeScript 5.9.3, Vite 6.4.6,
Vitest 3.2.7, React 18.3.1, Tailwind CSS 3.4.19, ESLint 9.39.5, Jest 29.7.0,
`@nestjs/typeorm` 11.0.3. Lockfile: 907 packages. Target runtime Node 22 LTS
(local verification ran on Node 24.22.1).

## Not verified in M1 (honest gaps)

- **CI workflow** (`.github/workflows/ci.yml`): YAML validated only
  (`yaml.safe_load`). Never executed — no GitHub remote exists yet
  (`kansoplant/kanso-relay` not created; see `REMOTE.md`).
- **`docker-compose.yml`**: YAML validated only. Never run — no Docker on
  this machine. PostgreSQL was installed via apt instead, for the
  migration/e2e verification above.
- **Quota / token use**: not measurable — the runtime reports usage against
  the allowance, not per-run tokens. No number is claimed here.

## Commits (branch `main`, local only, no remote)

- `1feaba3` m1(scaffold): pnpm workspaces, NestJS API + React web skeleton, dev env, CI
- `f9a8d87` m1(schema-api): PostgreSQL schema, TypeORM migration, shared types, API contracts
- `683cd37` m1(docs): MVP specification, architecture, ADRs, deployment/recovery guides
- (verification fixes + this benchmark: `m1/verification` branch, merged to `main` after the checks above)

## Files delivered

- Docs: `README.md`, `AGENTS.md`, `ARCHITECTURE.md`, `CHANGELOG.md`,
  `REMOTE.md`, `docs/specification.md`, `docs/adr/0001–0008`,
  `docs/api/rest.md`, `docs/api/mcp.md`, `docs/deployment/development.md`,
  `docs/deployment/docker.md`, `docs/recovery/backup-restore.md`,
  `docs/testing/strategy.md`, this file.
- Code: `apps/api` (NestJS skeleton + database module/entities/migration),
  `apps/web` (React+Vite skeleton), `packages/shared` (types/constants +
  tests), `apps/hook` (hook script + tests), `.github/workflows/ci.yml`,
  `docker-compose.yml`, `.env.example`.
