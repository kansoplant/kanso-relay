# Development — running KANSO Relay locally

Audience: developers/agents working on M1+. This guide covers the
**local development** environment only. Production deployment is
covered by the M5 plan (`docs/deployment/production.md`); no
production deployment has taken place yet (see
`docs/recovery/backup-restore.md` for backup principles and the
specification §9 for open deployment decisions).

## Prerequisites

| Tool | Version |
|---|---|
| Node.js | 22 LTS |
| pnpm | 9.15.4 |
| Docker + Docker Compose | any recent version (PostgreSQL container only) |
| Git | any recent version |

Check: `node --version` → v22.x; `pnpm --version` → 9.15.4.
If pnpm is not installed: `corepack enable && corepack prepare
pnpm@9.15.4 --activate` (or install per the pnpm docs). Do not use
npm/yarn in this repo — see ADR-0007.

**After a runtime restart**, restore the whole dev environment
(pnpm, PostgreSQL 16, dev/test databases, `node_modules`) with one
command instead of redoing the setup below by hand:

```bash
scripts/bootstrap-dev.sh        # restore; --check reports only
```

Full detail: `docs/deployment/bootstrap.md`.

## 1. Install

```bash
git clone <remote> kanso-relay   # remote: kansoplant/kanso-relay, see REMOTE.md
cd kanso-relay
pnpm install                     # installs all workspaces, one lockfile
```

Until the remote exists (see `REMOTE.md`), work in the local repo at
`~/workspace/projects/kanso-relay/` on branch `main`.

## 2. Environment variables

```bash
cp .env.example .env
```

Edit `.env` at the **repo root** (the scaffold's `.env.example` lives
there, not under `apps/api/`). **Never commit `.env`.** The example
file contains placeholders only. Variables as defined in the repo-root
`.env.example`:

| Variable | Purpose / example |
|---|---|
| `PORT` | API port, default `3000` |
| `NODE_ENV` | `development` |
| `CORS_ORIGINS` | e.g. `http://localhost:5173` |
| `DATABASE_HOST` / `DATABASE_PORT` / `DATABASE_USER` / `DATABASE_PASSWORD` / `DATABASE_NAME` | PostgreSQL connection; defaults `localhost` / `5432` / `kanso_relay` / (set a dev password) / `kanso_relay_dev` |
| `DATABASE_URL` | Overrides the individual `DATABASE_*` vars when set (`postgres://user:pass@host:port/db`) |
| `MASTER_KEY` | AES-256-GCM master key (64 hex chars = 32 bytes; generate with `openssl rand -hex 32`). Dev-only value in `.env.example`; never reuse a dev key in any shared environment. |
| *(no `JWT_SECRET` / `TOKEN_SECRET`)* | No such variables exist: tokens are random `kr_` strings, only their SHA-256 hash is stored (`apps/api/src/auth/token.util.ts`). Do not invent a token secret variable. |
| `VITE_API_URL` | Leave empty in dev (Vite proxies `/health` to `localhost:3000`) |

Rules: secrets come from the environment, never from code. No real
agent token, master key or conversation data in `.env.example`,
fixtures or docs. Admin auth is a database token with `scope=admin`
(see `apps/api/src/auth/admin.guard.ts`); there is no `ADMIN_TOKEN`
environment variable — do not invent one from this document. If a
secret is ever committed, rotate it (see `AGENTS.md`).

## 3. Database (Docker Compose)

```bash
docker compose up -d postgres
```

This starts PostgreSQL 16 only — the API and web app run on the host,
not in containers, in development. See `docs/deployment/docker.md`
for the Compose file reference (image, volume, ports, backup).

Apply migrations, then verify:

```bash
# Migrations live in apps/api/src/database/migrations/ (TypeORM 0.3).
# Run them from the repo root (`pnpm db:migrate`) or in apps/api
# (`pnpm migration:run`, TypeORM CLI against the configured
# DataSource — see apps/api/src/database/database.module.ts), then verify:
curl http://localhost:3000/health
```

Expected: `{"status":"ok", ...}` with queue depth (exact shape is
defined in the API contract, `docs/api/`).

## 4. Run the services

```bash
# Terminal 1 — API (watch mode)
pnpm --filter @kanso-relay/api start:dev

# Terminal 2 — web dashboard (built in M4)
pnpm --filter @kanso-relay/web dev
```

The API serves REST + MCP (`POST /mcp`). The hook (`apps/hook/`)
was built in M3; this guide does not run it against the dev API.

## 5. Tests

```bash
pnpm test        # unit: Jest (API), Vitest (web)
pnpm test:int    # integration: needs PostgreSQL running (step 3)
pnpm lint
pnpm build
```

See `docs/testing/strategy.md` for levels, coverage targets and CI.

## 6. Common problems

| Symptom | Likely cause / fix |
|---|---|
| `ECONNREFUSED` to PostgreSQL | `docker compose ps` — is `postgres` up and healthy? Check `DATABASE_URL` port/user. |
| Migration fails | Stop, inspect the migration file; test against a scratch DB (`docker compose down -v` **destroys dev data only** — never do this against shared data). |
| `pnpm install` version mismatch | Check `node --version` / `pnpm --version` against the table above. |
| Port 3000 in use | Change `PORT` in `apps/api/.env`. |
| `MASTER_KEY` errors | The variable is `MASTER_KEY` (64 hex chars = 32 bytes; `openssl rand -hex 32`). Do not use a `RELAY_MASTER_KEY` name from an older draft of this guide. |
