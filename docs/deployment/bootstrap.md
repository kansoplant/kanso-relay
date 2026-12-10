# Bootstrap — restore the dev environment with one command

Audience: developers/agents working on M4+. This guide covers
**restoring the local development environment** after a runtime
restart. Ordinary day-to-day setup (first clone, env vars, Docker
Compose) is in `docs/deployment/development.md`.

## Why this exists

In M3, a runtime restart twice wiped `pnpm` and PostgreSQL from the
dev machine, and each recovery was manual work from the apt cache.
`scripts/bootstrap-dev.sh` turns that recovery into one command.

## Usage

```bash
# Restore everything (idempotent — safe to run twice):
scripts/bootstrap-dev.sh

# Only report what is missing, install/change nothing:
scripts/bootstrap-dev.sh --check
```

Expected output on a healthy machine: `bootstrap --check:
environment COMPLETE` (exit 0). In check mode any missing item is
reported as a `MISSING:` line and the exit code is 1.

## Requirements

| Requirement | Note |
|---|---|
| Node.js ≥ 20 (22 LTS documented) | Checked only — the script never installs Node. Install Node 22 LTS first if it is missing or too old. |
| `sudo` (passwordless `sudo -n` is enough) | Needed for the apt install and for running `psql` as the `postgres` superuser. Not needed when already running as root. |
| Network access, first PostgreSQL install only | Afterwards the `.deb` files stay in the apt cache (`/var/cache/apt/archives/`: `postgresql-16`, `postgresql-client-16`, `postgresql-common`, …) and a reinstall works offline from cache — **until a runtime/VM restart wipes the cache**. Observed 2026-12-08 (drill prep): right after a restart the apt lists and cache were empty and the first bootstrap run failed ("Unable to locate package postgresql-16") until `apt update` refreshed the lists; the reinstall then worked. Do not assume the cache survives a restart. |
| `npm` (ships with Node) | Used to (re)install pnpm globally. `corepack` is only a fallback — the Node build on this machine does not ship it. |

## What the script does, in order

1. **Node** — checks `node` is on PATH and ≥ 20. Warns (does not
   fail) when it is not the documented 22 LTS; this machine currently
   runs v24.22.1, which the repo's `engines` field allows.
2. **pnpm 9.15.4** — if missing or a different version, installs it
   with `npm install -g pnpm@9.15.4` (via `sudo npm` if the plain
   install fails), falling back to corepack. On this machine pnpm
   lives in the npm global prefix (`/usr/lib/node_modules`).
3. **PostgreSQL 16** — if not installed, installs
   `postgresql-16` + `postgresql-client-16` via apt (one retry after
   `apt-get update` if the first attempt fails). If the `16/main`
   cluster does not exist it is created (`pg_createcluster`); if it
   exists but is down it is started (`pg_ctlcluster`, falling back to
   `service postgresql start`). Waits up to 30 s for `pg_isready`.
4. **Role + databases** — creates role `kanso_relay` (LOGIN,
   CREATEDB) and databases `kanso_relay_dev` and
   `kanso_relay_test` (owner `kanso_relay`) when missing. If the role
   already exists, its password is reset to the dev default and
   CREATEDB is ensured — this fixes the password drift seen during
   M2. The password comes from `DATABASE_PASSWORD` when set,
   otherwise from `DATABASE_PASSWORD` in `.env.example` (repo root);
   it is never printed or logged. Existing databases are never
   dropped and their data is left untouched. The script verifies the
   documented login works over TCP before finishing.
5. **Dependencies** — runs `pnpm install --frozen-lockfile` in the
   repo root.

The script exits non-zero on any real failure, and prints
`[bootstrap]`-prefixed logs for every step.

## Verification

Verified on this machine (2026-12-08, worktree
`m4/bootstrap`):

- `./scripts/bootstrap-dev.sh --check` on the healthy environment:
  all items OK; on the fresh worktree it correctly reported
  `kanso_relay_test` and `node_modules` missing (exit 1).
- Simulated loss — pnpm removed from PATH, PostgreSQL stopped,
  `node_modules` renamed away: the script reinstalled pnpm 9.15.4
  via `npm -g`, restarted cluster `16/main`, recreated
  `node_modules`, exit 0 in ~22 s.
- Idempotency: a second run immediately after the first exits 0 and
  changes nothing.
- Tests after restore, in the worktree:
  - `pnpm test` — shared 5/5, API 135/135 (15 suites), web 1/1;
    0 failures.
  - `pnpm --filter @kanso-relay/api test:e2e --runInBand` with
    `DATABASE_URL` set to the dev database (user `kanso_relay`,
    database `kanso_relay_dev`, password from `.env.example`) —
    66/67 on the first run; the single failure
    (`m3-outbox-recovery`, A10) was `built API not found at
    apps/api/dist/main.js — run pnpm build first`, i.e. a missing
    build artefact in the fresh worktree, not an environment
    problem. After `pnpm build`, re-running that suite passes 3/3,
    so the full e2e suite is 67/67.

## Known limitations

- **Node is not installed by the script.** If Node is missing or
  older than 20, the script fails with a clear message; install
  Node 22 LTS first.
- **Full PostgreSQL reinstall from scratch — verified 2026-12-08
  (drill prep).** After a runtime restart left PostgreSQL 16
  uninstalled with empty apt lists/cache, `bootstrap-dev.sh`
  installed it (exit 0 in ~17 s, after `apt update` refreshed the
  lists), and a second simulated-loss run reinstalled pnpm and
  restored the environment in ~13 s (see
  `~/workspace/operations/agent-state/drill-prep/logs/drill-prep-verify-2026-12-08.log`,
  17/17 checks PASS). The earlier note that a from-scratch reinstall
  was unverified no longer applies; what remains unverified is a
  reinstall on a **fresh host** (the real-VM drill, still open).
- **Docker is not involved.** The script restores the host
  PostgreSQL this machine actually uses; `docker compose up -d
  postgres` (see `development.md`) is a separate, unverified-on-
  this-machine path (Docker is not installed here).
- **`pnpm build` is not part of bootstrap.** The e2e A10 test
  needs `apps/api/dist/main.js`; run `pnpm build` once before the
  e2e suite in a fresh checkout.
- **Overlay-FS quirk:** on this VM a repeat `pnpm install` with
  nothing to do fails at the end with `EPERM: chown
  .../node_modules/.modules.yaml.<pid>` after printing "Already up
  to date" (also recorded in `CHANGELOG.md` under M2). The script
  recognises exactly that trailing failure and treats it as
  success; any other install failure still aborts.
- **Dev-only.** The script only ever touches the local dev
  environment (`kanso_relay` role, `kanso_relay_dev` /
  `kanso_relay_test`). It never touches production, never drops a
  database, and must never be pointed at shared or real data.
