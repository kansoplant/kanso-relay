# Docker Compose — development reference

This file describes `docker-compose.yml` at the repo root. **Note:**
`docker compose config` passed for both this file and
`docker-compose.trial.yml` in 827b4fe (official standalone Compose
v5.8.1; YAML/interpolation validation only). A live
`docker compose up` has not been run for either file — Docker is not
installed on the current dev machine — and the first `up` of the
trial stack happens on the Windows trial host. Verify by running
`up` on a machine with Docker before relying on it.

Default behaviour: Compose runs **PostgreSQL 16 only**. The API and web
app run on the host via pnpm (see `docs/deployment/development.md`).
Production deployment is covered by the M5 plan
(`docs/deployment/production.md`); this file is the development
reference only.

## Services (as in the file)

### `postgres` (default)

- Image: `postgres:16.16` (full version pinned; do not float to
  `postgres:latest`).
- Database/user/password come from the environment, with defaults
  `DATABASE_NAME=kanso_relay_dev`, `DATABASE_USER=kanso_relay`,
  `DATABASE_PORT=5432` (see root `.env.example`). Set
  `DATABASE_PASSWORD` in `.env`; never commit a real password.
- Port: `${DATABASE_PORT:-5432}:5432`.
- Volume: named volume `pgdata` → `/var/lib/postgresql/data`. It
  persists across `docker compose down` and is removed only by
  `docker compose down -v` — which **destroys dev data**.
- Healthcheck: `pg_isready -U ${DATABASE_USER} -d ${DATABASE_NAME}`.

### `api` and `web` (profile `dev` only)

The Compose file also defines `api` (build `apps/api/Dockerfile`)
and `web` (build `apps/web/Dockerfile`) under profile `dev`
(`docker compose --profile dev up`). Both Dockerfiles exist since
827b4fe, so the profile is no longer aspirational — but the `api` /
`web` services have only passed `docker compose config` validation;
a live `--profile dev` run has not happened yet. Until it has, run
the API and web on the host as in `docs/deployment/development.md`.

## Commands

```bash
docker compose up -d postgres     # start database only (default)
docker compose ps                 # status
docker compose logs -f postgres   # logs
docker compose stop postgres      # stop (data kept in pgdata)
docker compose down               # stop + remove containers (data kept)
docker compose down -v            # DESTROYS dev data in pgdata
```

## Local backup

For a dev database, a logical dump is enough (see
`docs/recovery/backup-restore.md` for the full procedure and its M5
scope). Use the actual dev credentials from `.env`:

```bash
docker compose exec postgres pg_dump -U kanso_relay -d kanso_relay_dev \
  > backup-dev-$(date +%F).sql
```

Restore:

```bash
docker compose exec -T postgres psql -U kanso_relay -d kanso_relay_dev \
  < backup-dev-YYYY-MM-DD.sql
```

Backups contain encrypted message content and metadata; treat a dump
like database data — do not commit it, do not share it outside the
team, and delete dev dumps when no longer needed. Backup retention
(max 7 days) applies to real backups; dev dumps should be kept even
shorter.
