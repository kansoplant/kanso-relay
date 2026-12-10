# AGENTS.md — Working in kanso-relay

This file is for agents (and humans) working in this repository. It
states how work is done here. Project-level governance (Owner, Chief
Agent, Single Writer for the shared knowledge base) lives outside this
repo; this file covers the repo only.

## Repository

- Remote: `kansoplant/kanso-relay` (Private). Current status —
  **created 2026-12-07 by anh Trần, empty, visible to the GitHub
  Connector**; first push is blocked on Muse GitHub App write access
  (install the App for `kansoplant` and select `kanso-relay`), see
  `REMOTE.md`. Do not attempt to create the remote (no GitHub
  Connector creation, no `gh` CLI, no credentials, no browser
  login). Work on the local repo on `main` until the remote is
  ready; Hanah manages the push.
- Branching: short-lived feature branches per work unit
  (`m1/<slug>`, `m2/<slug>`, …); merge to `main` only when the
  acceptance checks in "Before merge" pass. No force push, no history
  deletion on `main`.
- The approval record's first assumption (`heijiboy/kanso-relay`) is
  superseded: the remote is `kansoplant/kanso-relay`. If any doc still
  says `heijiboy/kanso-relay`, treat it as stale and fix it.

## Layout

```
apps/api/         NestJS service (REST + MCP) — M2+
apps/web/         React dashboard — M4 (scaffolded in M1)
apps/hook/        Bash native hook + outbox spool — M3
packages/shared/  Shared types / DTOs / constants (no secrets, no DB)
docs/             specification.md, adr/, api/, deployment/,
                  recovery/, testing/
ARCHITECTURE.md   Module map and boundaries (normative)
REMOTE.md         Remote repository status (normative for remote)
```

## Commands

```bash
pnpm install                          # install all workspaces
docker compose up -d postgres         # dev database only
pnpm --filter @kanso-relay/api start:dev
pnpm --filter @kanso-relay/web dev     # M4+
pnpm test                             # unit tests (Jest API, Vitest web)
pnpm test:int                         # integration (needs PostgreSQL)
pnpm lint                             # lint all workspaces
pnpm build                            # build all workspaces
```

Package names: `@kanso-relay/api`, `@kanso-relay/web`,
`@kanso-relay/shared` (confirm in each `package.json`; if a scaffold
uses a different name, update this file in the same change).

## Rules

### Scope

- Stay inside the assigned milestone and task. KANSO Relay is
  communication infrastructure only — do not add task management,
  knowledge management, quota management or work-assignment logic
  (see `docs/specification.md` §7).
- Do not claim exactly-once delivery anywhere (code, docs, UI).
  The guarantee is at-least-once delivery with idempotent processing
  (`ARCHITECTURE.md` §5).
- WebSocket is **not** used in M1 (ADR-0008). Do not introduce a WS
  endpoint, client or dependency without a new ADR.
- Dashboard work is M4. In M1, specify it only; do not build it.

### Code

- TypeScript strict; NestJS modules own their tables (one owner per
  table — `ARCHITECTURE.md` §4). No cross-module writes to another
  module's tables; no business logic in controllers.
- Schema changes go through a versioned TypeORM migration only.
  Never enable `synchronize: true` against shared or real data.
- No plaintext message-content column; only the `crypto` module
  touches the master key; never log message content or secrets.

### Secrets

- **Never commit** secrets, credentials, the master key, agent/admin
  tokens, or real conversation data. No `.env` files, no keys in code,
  tests, fixtures or docs. Use `.env.example` with placeholders only.
- Master key and tokens come from the environment / secret store.
  If you find a secret committed, stop, report it, and rotate it —
  do not just delete the file and carry on.
- Test data is simulated only. No real agent messages in fixtures.

### Commits

- One meaningful work unit per commit; message in English, imperative
  mood, with scope prefix, e.g. `m2(queue): add lease renewal`.
- Reference the milestone/task id in the message when one exists.
- Update `CHANGELOG.md` (Unreleased section) in the same change when
  behaviour or docs of note change.
- A new architectural decision needs a new ADR in `docs/adr/`
  (next number, template: Context / Decision / Consequences /
  Alternatives considered) — decisions are not buried in commit
  messages.

### Before merge

1. `pnpm lint` and `pnpm build` pass.
2. `pnpm test` passes; new behaviour has tests (see
   `docs/testing/strategy.md` for the required level).
3. Migrations (if any) apply cleanly to a scratch database and are
   reversible.
4. No secret in the diff (check `git diff` for tokens, keys, `.env`).
5. Docs updated in the same PR when behaviour, API or operations change
   (specification, architecture, ADR, deployment or recovery docs as
   applicable).
6. CI is green. Do not merge on a red required check.

### Review

- Every merge to `main` is reviewed (by Hanah or a designated
  reviewer agent). The reviewer checks the result and evidence, not
  just the report: run the tests, read the diff.
- Two rework rounds on one task are the threshold to re-evaluate:
  continue fixing, change method, reassign, or escalate — not to
  loop indefinitely.
