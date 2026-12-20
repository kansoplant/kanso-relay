# Production Deployment Guide — KANSO Relay

Status: **plan only — NOT deployed.** This document is a deployment
plan for the Owner's existing cloud server. No production deployment
has taken place, and none may take place without a separate Owner
approval (see §1 and §12). The production hosting target is the
Owner's existing cloud server, per the approval record
(`~/workspace/knowledge/governance/kanso-relay-project-approval.md`).
Local Docker Compose is development-only
(`docs/deployment/docker.md`).

> **Plan status (2026-12-08, post-MVP item 4):** this guide is now a
> complete deployment plan: prerequisites, ordered steps, secret
> preparation, post-deployment verification (§11), monitoring and
> logging (§9), backup and restore runbook (§10), rollback (§6) and
> a formal go/no-go checklist (§12). What is still missing is listed
> in §13 — every item there is a real gap, not a formality. In
> particular the cloud server itself has **not been identified or
> assessed** (§2 is blank), so this plan is executable only after
> the Owner supplies the host facts in §13.

Audience: the operator who performs the deployment (Hanah as Chief
Agent / admin operator) and the Owner, who approves it. Related:
`docs/deployment/development.md` (dev setup),
`docs/deployment/docker.md` (Compose reference),
`docs/deployment/hook.md` (per-agent hook),
`docs/deployment/native-hook.md` (native hook install procedure),
`docs/deployment/dashboard.md` (dashboard),
`docs/operations/operational-acceptance.md` (operational
acceptance checklist — the go/no-go gate before production),
`docs/deployment/operations.md` (day-to-day operations),
`docs/recovery/backup-restore.md` (backup principles),
`docs/recovery/vm-replacement-drill-plan.md` (recovery drill),
`docs/api/rest.md` (API contract), `ARCHITECTURE.md`.

## 1. Deployment status and approvals required

**Nothing in this guide has been executed against a production
host.** The relay currently runs only in development on the dev VM
and in e2e tests against scratch databases. The following items each
need an explicit Owner decision **before** a real deployment. Do not
treat this guide as approval to deploy.

| # | Item needing Owner approval | Status | Why it cannot be decided by the operator |
|---|---|---|---|
| D-1 | Production host: confirm the existing cloud server (hostname, provider, account) and that the relay may run on it | **OPEN** | The approval record names "Cloud Server hiện có của anh" but no host has been identified or assessed yet (§2 is the assessment to fill in) |
| D-2 | Master-key holder and custody: who generates, holds and backs up `MASTER_KEY`, and the rotation/revocation process | **OPEN** | Specification §9.1 — open since M1. The master key decrypts all stored message content; losing it loses all content, leaking it exposes all content. There is **no key-rotation mechanism** implemented — rotation needs a key-versioned re-encryption plan, which does not exist |
| D-3 | Root admin-token holder: who holds the first admin token and how it is handed over | **OPEN** | Specification §9.1 — open since M1. The first admin token is created by a manual DB step (§5.4); there is no bootstrap CLI yet |
| D-4 | Break-glass metadata inspection: keep or remove `POST /admin/messages/:id/inspect` (and `.../purge`) | **DECIDED 2026-12-08 — KEEP `inspect`** | Owner decision 2026-12-08: keep the `inspect` endpoint; every use needs per-instance Owner approval + full audit (`message.inspect` / `message.purge`); inspect is metadata-only (`contentRedacted: true`) under the admin/content boundary recorded 2026-12-14 in specification §10. See `docs/deployment/operations.md` §4.1 |
| D-5 | Admin rate limit: separate limit for `/admin/*` endpoints, or keep the shared 60 req/min | **DECIDED 2026-12-08 — admin 120 req/min, agent 60 req/min (ADR-0015)** | Owner decision 2026-12-08, Option B. Implemented: `docs/adr/0015-admin-rate-limit-120.md`, rest.md §2 |
| D-6 | Admin thread visibility — implementation of the approved principle | **DECIDED (principle) + IMPLEMENTED** | Owner approved the principle on 2026-12-08 09:55 (admin may monitor **metadata** of all threads, delivery status and queues without thread membership; **no default right to read message content**). Implemented in M5: `GET /admin/threads`, `GET /admin/threads/:id`, `GET /admin/threads/:id/messages` — metadata only (ADR-0013, rest.md §5.5). No longer a deployment blocker |
| D-7 | Domain and TLS: the production hostname and how its certificate is obtained/renewed | **OPEN** | No domain has been assigned to the relay; TLS is mandatory (rest.md §1) |
| D-8 | Backup storage location and retention confirmation (max 7 days, ADR-0005) | **OPEN** | Backups contain ciphertext + metadata; where they live and who can read them is a data decision |
| D-9 | Go-live itself: approve the completed §2 assessment, the §12 go/no-go checklist result, and the rollback plan (§6) | **OPEN** | Approval record: "cần triển khai production" is an Owner decision; M5 delivers the guide, not the deployment. MVP Functional Acceptance (conditional, 2026-12-08 13:09) does **not** by itself authorise production deployment |
| D-10 | Hook fallback: no working fallback exists (see §5.9 / native-hook.md §6). Accept go-live with **no fallback** (messages wait safely in PostgreSQL until the hook recovers, latency unbounded), or approve enabling the implemented staleness-gated fallback hook first | **OPEN** | The fallback is implemented and tested (ADR-0016: second hook definition, 60 s poll, acts only on stale pending work; `apps/hook/fallback.test.sh` 52/52), but its definition starts DISABLED and is not installed on the live machine — enabling it is a separate Owner decision; the old 60 s cron-worker proposal was rejected (ADR-0016 §1: 1,440 agent turns/day). Do not enable it from this plan alone |

## 2. Cloud-server assessment checklist

Fill this in against the actual server **before** any deployment
step. Every row must have an answer; a blank row blocks go-live.
**Current state: every row is UNKNOWN — no host has been
identified.** Do not invent values; record what the Owner (or the
host console) actually reports.

| # | Check | How to verify | Result (fill in) |
|---|---|---|---|
| 1 | CPU | `nproc` — record vCPU count | _UNKNOWN_ |
| 2 | RAM | `free -m` — record total/available | _UNKNOWN_ |
| 3 | Storage: size + free space | `df -h /` and the data volume — record free GB | _UNKNOWN_ |
| 4 | Storage: type (SSD vs HDD) and whether the PostgreSQL data directory is on a persistent volume (not ephemeral / not `/tmp`) | `lsblk`, mount table | _UNKNOWN_ |
| 5 | OS + version (Ubuntu/Debian, LTS?) and patch level | `lsb_release -a`, `uname -r` | _UNKNOWN_ |
| 6 | Node.js 22 LTS and pnpm 9.15.4 installable (or already installed) | `node --version`, `pnpm --version` | _UNKNOWN_ |
| 7 | PostgreSQL 16 installable (apt repo or container) | `apt-cache policy postgresql-16` or `docker --version` | _UNKNOWN_ |
| 8 | Docker present? (optional — see §3: the recommended path runs Node directly; Docker is only needed if the container path is chosen) | `docker --version`, `docker compose version` | _UNKNOWN_ |
| 9 | Network: inbound ports — which ports are open, and is 3000 (API) reachable only via the reverse proxy, never directly from the internet? | Cloud firewall / security-group rules + `ss -tlnp` | _UNKNOWN_ |
| 10 | Firewall: SSH restricted (key-only, limited source IPs if possible) | `sshd -T`, firewall rules | _UNKNOWN_ |
| 11 | Domain: hostname assigned, DNS A/AAAA record pointing at the server | `dig +short <relay-host>` | _UNKNOWN_ |
| 12 | HTTPS: certificate source (Let's Encrypt / provider) and renewal mechanism | Certbot / provider console | _UNKNOWN_ |
| 13 | Database: dedicated PostgreSQL role + database for the relay (not the `postgres` superuser, not shared with other apps' data) | `psql -c '\du'`, `\l` | _UNKNOWN_ |
| 14 | Backup: destination for `pg_dump` output (separate disk / object storage / off-host), with access limited to the operator | Backup path + permissions | _UNKNOWN_ |
| 15 | Access: who has SSH / sudo on this host, and is the relay run under a dedicated non-root OS user? | `getent passwd`, sudoers | _UNKNOWN_ |
| 16 | Rollback: can the previous version be restored (previous checkout + previous database dump available)? | §6 — confirm before go-live | _UNKNOWN_ |
| 17 | Monitoring: how will the operator notice the relay is down (health endpoint polled from where, alert to whom)? | Monitoring setup (§9) | _UNKNOWN_ |
| 18 | Clock: NTP synchronised (lease expiry, retention TTLs and audit timestamps depend on the clock) | `timedatectl` | _UNKNOWN_ |
| 19 | Code source: how does the code reach the host? The remote `kansoplant/kanso-relay` is active with full history on `main`, CI, and the branch/pull-request flow (REMOTE.md); code reaches the host by cloning/fetching an approved commit or tag from that remote, never from an unreviewed branch. Confirm the production host's read access to the remote | `git ls-remote` / approved commit record | _UNKNOWN_ |
| 20 | Outbound network: can the host reach the npm registry (for `pnpm install`) and can agents reach the host on 443? | `curl -sI https://registry.npmjs.org`, agent-side `curl https://<relay-host>/health` | _UNKNOWN_ |

### Trial host (Windows, 2026-12-08)

The **trial** host is identified — it is NOT the production Cloud
Server. Owner decision 2026-12-08: deploy the relay **experimentally**
on the Owner's Windows machine (Ryzen 7 5700X, 32 GB RAM, WSL2,
Docker Desktop, Cloudflare Tunnel already active). The trial runs
as an independent stack (Compose, persistent PostgreSQL volume,
only app ports via the Tunnel, separate subdomain, no effect on the
existing Orca connection) and does **not** migrate the current
communication system. Trial domain decided 2026-12-08:
`relay.cucmamxoi.com` (`CORS_ORIGINS` and `RELAY_PUBLIC_URL` =
`https://relay.cucmamxoi.com`; Tunnel hostname
`relay.cucmamxoi.com`). Trial packaging:
`apps/api/Dockerfile`, `apps/web/Dockerfile`,
`apps/web/nginx.trial.conf`, `docker-compose.trial.yml`,
`.env.trial.example` (see §3, container path). The trial host facts
above do **not** fill the 20 rows of this table: the production
Cloud Server is still UNKNOWN in every row, and production
deployment still needs D-1–D-10 (§1) and a completed §2 assessment
for that host.

## 3. Target architecture (single host, no HA)

The MVP is a **single-host Modular Monolith** (approval record:
no microservices, Redis, Kubernetes or HA until a proven need).
One host runs:

```
Internet ──TLS──> reverse proxy (nginx) ──> API (Node.js, systemd, :3000)
                                              └─> PostgreSQL 16 (same host or
                                              │    managed DB on the same network)
                                              └─> retention job (in-process timer)
Dashboard (static build) ── served by the same reverse proxy
Per-agent hook ── runs on each agent's own machine, polls the API
                  over HTTPS every 10 s (ADR-0006/ADR-0011/ADR-0014)
```

- **API:** run directly on the host with Node.js under systemd
  (`pnpm --filter @kanso-relay/api start:prod` → `node dist/main`).
  This is the path proven in development (M4 live verification ran
  `dist/main` against real PostgreSQL 16.16; WAKE-REUSE verified the
  same build end-to-end against a scratch DB).
- **Web dashboard:** static build (`pnpm --filter @kanso-relay/web
  build`), served by the reverse proxy. Build-time `VITE_API_URL`
  must be set to `https://<relay-host>` (see §5.5). In dev the Vite
  proxy handles this; in production there is no Vite dev server.
- **Container path (trial-ready, 2026-12-08):**
  `apps/api/Dockerfile` and `apps/web/Dockerfile` now exist, with
  `docker-compose.trial.yml` (stack `kanso-relay-trial`: PostgreSQL
  16, API, nginx-served dashboard) and `.env.trial.example`. The
  trial Compose file was validated with `docker compose config`
  (official standalone binary, 2026-12-08) — YAML/interpolation
  only; `docker compose up` and the image builds have **not** run
  yet (no Docker daemon on the dev machine). The first `up` runs on
  the Windows trial host (see §2, "Trial host"). The dev Compose
  file (`docker-compose.yml`, profile `dev`) is a separate file and
  is unchanged by the trial packaging; it has still never been
  verified by running it. For production, systemd (§5.7) remains
  the only deployable path until the container stack is proven on
  the trial host and a production container decision is made.
- **Pinned image tags (2026-12-08, finding 4.8a):** every image
  reference in the Dockerfiles, Compose files and CI is pinned to a
  full version — no `latest`, bare-major or bare-`alpine` tag.
  Resolved 2026-12-08 from the Docker Hub official-image pages
  (`https://hub.docker.com/_/node`,
  `https://hub.docker.com/_/nginx`,
  `https://hub.docker.com/_/postgres`):

  | Image | Pinned tag | Why this version |
  |---|---|---|
  | Node.js (API + web build, API runtime) | `node:22.23.5-bookworm-slim` | Latest Node 22 patch on Docker Hub on 2026-12-08; `bookworm-slim` keeps the runtime small |
  | nginx (web runtime) | `nginx:1.30.8-alpine3.24` | nginx **stable** branch; 1.30.8 is the current stable patch (mainline is 1.31.10). Both 1.30.8 and 1.31.10 carry the November 2026 CVE fixes; stable was chosen for the trial/prod dashboard. The previous `nginx:alpine` floated on mainline |
  | PostgreSQL (trial + dev Compose, CI service) | `postgres:16.16` | Current PostgreSQL 16 patch (12 Nov 2026 security release, 52 CVEs fixed); also the version running on the dev VM (`SELECT version()` → 16.16). The `latest` tag now points at PostgreSQL 19 — never use it here |

  Bump a pin only deliberately (new patch + a rebuild + the §11 probe
  on the trial host, or a green CI run for dev). `scripts/check-pinned-images.sh`
  (run in CI) fails on any unpinned `FROM`/`image:` tag.
- **Prod-only API runtime (2026-12-08, finding 4.8b):** the API
  runtime image is built with `pnpm deploy --prod` — production
  dependencies only, no `typescript`/`ts-node`/`jest`/`@nestjs/cli`,
  and it no longer copies the build stage's whole `node_modules`.
  Migrations run from compiled JS
  (`typeorm -d dist/database/data-source.js migration:run`, via
  `apps/api/docker-entrypoint.sh`); the `migration:run` ts-node script
  remains for host/dev use only. The new runtime image has **not**
  been built yet — there is no Docker daemon on the dev machine, so
  the first `docker build` of it still has to run on the trial host
  before redeploy (trial doc §6.2).
- **No WebSocket** (ADR-0008). No Redis. One API instance only: the
  rate limiter is in-memory per process (rest.md §2), so a second
  instance would enforce the limit separately per instance.
- **No production CI/CD:** `.github/workflows/ci.yml` runs only
  lint · typecheck · unit/e2e tests · build on push/PR. There is no
  deploy job, no staging environment and no automated release. Every
  production deploy is a manual, recorded operator action (§5.2,
  §6, §12).

## 4. System requirements

### 4.1 Measured on the dev environment (2026-12-08)

These numbers are **measurements on the dev VM**, on a near-empty
system — they are a floor, not a load-tested sizing.

| Item | Measured value | How measured |
|---|---|---|
| Dev VM | 4 vCPU, 8 GB RAM, 150 GB disk (149 GB free) | `nproc`, `free -m`, `df -h` |
| PostgreSQL | 16.16, running, accepting connections | `pg_isready`, `psql` |
| API process (built `dist/main`, Node 24.22.1, idle, empty queue) | **~148 MB RSS** | Started `node apps/api/dist/main.js` on port 3099 against the dev DB; `/health` → `ok`, `queueDepth: 0`; `ps` RSS 148 MB. Process stopped afterwards; no dev data changed |
| Dev database `kanso_relay_dev` | **8.4 MB** (near-empty — a few seeded rows only) | `pg_database_size` |
| Web build | JS 232.74 kB (gzip 70.30 kB), CSS 21.23 kB | `pnpm build` output, 2026-12-08 |
| Latency (WAKE-REUSE, real hook + real worker start, N=20) | send → worker-start median **10 501.5 ms**, p95 **12 789 ms** | `docs/benchmark/reuse-measurements.md` — dominated by the 10 s poll cadence, wide margin under the 30 s / 60 s thresholds |
| Hook traffic (WAKE-REUSE, 10-min idle) | 60 polls, 0 wakes | Same source — 1 `GET /queue` per 10 s per agent, no AI call |
| Burst (WAKE-REUSE) | 5, 20 and 50 messages → exactly 1 wake each, 0 lost, 0 duplicate | Same source |

### 4.2 Minimum host — ESTIMATE, needs confirmation

No load test has been run (no concurrent-agent / sustained-volume
test exists; the M5 measurements above are latency and burst
behaviour, not host sizing under load), so the minimum below is an
**estimate to be confirmed**, not a measured requirement. It is
derived from §4.1 (API ~150 MB idle, PostgreSQL small at rest, OS
overhead) plus headroom for message volume, retention jobs and
backups. Do not present it as measured.

| Resource | Estimated minimum | Basis / note |
|---|---|---|
| vCPU | 2 | API + PostgreSQL + reverse proxy are all light at MVP scale; 1 vCPU is workable but leaves no headroom for a retention run overlapping a burst |
| RAM | 2 GB | API ~150 MB idle (measured) + PostgreSQL (shared_buffers + connections, ~200–400 MB at rest) + OS/proxy ~300 MB; 2 GB leaves growth room. Re-check after a real load test |
| Disk | 20 GB SSD | OS + Node + PostgreSQL data + 7 days of backups (ADR-0005). Database growth depends on message volume and the 7-day/24-h retention TTLs — monitor `pg_database_size` weekly in the first month |
| Network | Stable outbound HTTPS (agents poll every 10 s); inbound 443 only (plus SSH) | Hook poll is 1 request/10 s/agent; at MVP scale this is negligible traffic |

Confirm or revise these numbers with a real load test before
ordering/sizing the host. Until §2 is filled in, the estimate
cannot even be checked against the actual server.

## 5. Deployment steps

Perform in order. Stop at the first failing step; do not skip ahead.
All commands run on the production host unless stated otherwise.
**Do not run any of this until D-1–D-10 (§1) are decided and §2 is
filled in.**

### 5.0 Pre-deploy snapshot (every deploy, including the first)

Before touching the host, record the baseline that rollback (§6)
depends on:

1. Deployed commit (for the first deploy: the approved tag/commit
   from §5.2; afterwards: the currently running commit —
   `git -C /opt/kanso-relay rev-parse HEAD`).
2. Applied migrations (`SELECT * FROM migrations ORDER BY timestamp;`
   — expect the three M1–M2 migrations, §5.6).
3. Queue depth (`GET /admin/queues` — totals + per-agent; §2.1 of
   the operations guide).
4. A `pg_dump` of the production database (§10.1) — for the first
   deploy this is the empty-database baseline; for later deploys it
   is the restore point.

Without that snapshot there is nothing to roll back to.

### 5.1 Prepare the host

1. Create a dedicated OS user (never run the relay as root):
   `sudo useradd -m -s /bin/bash kanso-relay`.
2. Install Node.js 22 LTS and pnpm 9.15.4
   (`corepack enable && corepack prepare pnpm@9.15.4 --activate`,
   per `docs/deployment/development.md`).
3. Install PostgreSQL 16 (apt or the provider's managed PostgreSQL).
   Record the version (`psql --version`).
4. Confirm the clock is synchronised (`timedatectl` — NTP active).
   Lease expiry, retention TTLs and audit timestamps depend on it.
5. Install nginx (reverse proxy) and, if Let's Encrypt is the TLS
   source (D-7), certbot. Do **not** open port 3000 in the cloud
   firewall — only 443 (+ SSH) is inbound (§2 rows 9–10).

> **Do NOT use `scripts/bootstrap-dev.sh` on the production host.**
> It is a dev-only bootstrap: it creates the dev/test databases
> (`kanso_relay_dev`, `kanso_relay_test`) and resets the dev role
> password to the dev default. There is no production bootstrap
> script in the repo (see §13, gap G-6) — host preparation is the
> manual steps above.

### 5.2 Get the code

```bash
sudo -u kanso-relay git clone <remote> /opt/kanso-relay
# remote: kansoplant/kanso-relay — active, see REMOTE.md.
# Deploy only an approved commit/tag that reached main through the
# branch/pull-request flow with independent review — never from an
# unreviewed branch. Operator bundle transfer is an emergency
# fallback only, from a reviewed checkout, recorded in the go-live
# checklist.
cd /opt/kanso-relay
sudo -u kanso-relay git checkout <approved-tag-or-commit>  # record it
sudo -u kanso-relay pnpm install --frozen-lockfile
```

Record the exact commit deployed (go-live checklist §7 / §12).
Verify the checkout before building: `git status` clean,
`git rev-parse HEAD` equals the approved commit, and `pnpm lint`
+ `pnpm build` pass on the host (or the build was verified in CI
for the same commit — ci.yml runs lint · typecheck · tests · build;
do not deploy a commit whose CI is red).

### 5.3 Database

```bash
# As the postgres superuser (or the managed-DB console):
sudo -u postgres psql -c "CREATE ROLE kanso_relay LOGIN PASSWORD '<generated>';"
sudo -u postgres psql -c "CREATE DATABASE kanso_relay OWNER kanso_relay;"
```

Do **not** reuse the dev role password or the dev database name in
production. Never enable `synchronize: true` (repo AGENTS.md).
The database password is generated by the operator, stored with
the other secrets (§5.4), and never written into a doc or ticket.

### 5.4 Environment and secrets

Create `/opt/kanso-relay/.env` owned by `kanso-relay`, mode `600`.
Copy the variable names from `.env.example`; set production values.
**Never commit `.env`, never paste a real secret into a doc, chat
log or ticket.**

| Variable | Production value |
|---|---|
| `PORT` | `3000` (localhost-only; the reverse proxy is the only public entry) |
| `NODE_ENV` | `production` |
| `CORS_ORIGINS` | `https://<relay-host>` only (the dashboard origin; no `localhost`, no `*`) |
| `DATABASE_URL` | `postgres://kanso_relay:<password>@localhost:5432/kanso_relay` (or the managed-DB URL). Takes precedence over the individual `DATABASE_*` variables (data-source.ts) |
| `DATABASE_HOST` / `DATABASE_PORT` / `DATABASE_USER` / `DATABASE_PASSWORD` / `DATABASE_NAME` | Only needed if `DATABASE_URL` is not set. Defaults in code are dev values (`localhost`, `5432`, `kanso_relay`, `kanso_relay_dev`) — never rely on defaults in production; set them explicitly |
| `MASTER_KEY` | 64 hex chars (32 bytes), generated with `openssl rand -hex 32`. **Holder and custody per D-2.** Only the `crypto` module reads it (`apps/api/src/crypto/`). Store it in the secret store the Owner designates; the `.env` file is the fallback only if the Owner approves that custody. Keep the key-version history (`encryption_key_id`) so a restore can still read older messages |
| `RELAY_OWNER_AGENT_ID` | UUID of the Owner's admin identity. Required for Owner-only issuance/revocation of separate `kv_` viewer tokens and per-thread grants; leave unset to keep those control routes unavailable. This does not grant admin message-content access |
| `APP_VERSION` | The deployed version (e.g. `0.1.0`) |
| `DATABASE_LOGGING` | Leave unset (default off). Set to `true` only while debugging a DB problem — TypeORM query logs can contain parameter values |
| `TRUSTED_PROXY_HOPS` | Number of proxies that append to `X-Forwarded-For` between the client and the API; the pre-auth rate limiter keys on the entry the outermost trusted proxy appended. Default `0` = ignore the header, key on the socket (all clients behind a proxy then share one budget). Set to the exact chain length only — e.g. `1` for a single nginx reverse proxy (§5.7), `2` when Cloudflare (Tunnel or proxied DNS) sits in front of that nginx. Declaring more hops than really append trusts client-spoofable entries and lets callers bypass the pre-auth limit by rotating the header; invalid values fall back to `0` |

No `JWT_SECRET`/`TOKEN_SECRET` variable exists in the implemented
auth: agent/admin tokens are random `kr_` strings and viewer tokens are
random `kv_` strings; only their SHA-256 hashes are stored
(`apps/api/src/auth/token.util.ts`). Do not invent a token secret
variable. The old M1 dev-only placeholder names in
`.env.example` have been removed — the implemented variable is
`MASTER_KEY`.

#### Secret preparation checklist (do this before §5.5)

1. **Master key** — generated once, by the holder named in D-2,
   with the Owner (or the Owner's designated holder) present:
   `openssl rand -hex 32`. Record **where** it is stored and **who**
   holds the backup copy; record the `key_id` that will be stamped
   on messages encrypted under it. Never store the key in the repo,
   in a chat log, or in the same place as the database backup.
   Losing the key loses all stored message content permanently;
   there is no recovery and no rotation mechanism (D-2).
2. **Database password** — generated by the operator
   (`openssl rand -hex 32` or the provider's generator); used only
   in `DATABASE_URL` / `DATABASE_PASSWORD` and in the `pg_dump`
   credentials (§10).
3. **First admin agent + token (D-3).** There is no bootstrap CLI or
   seed script in the repo. The first admin agent and its token must
   be created with the Owner (or the Owner's designated holder)
   present, by direct database insert, following the implemented
   token format (`kr_` + 32 random bytes hex, SHA-256 hash stored,
   `tokenPrefix` = first 7 chars, `scope = admin`):

   1. Generate the token: `node -e "console.log('kr_'+require('crypto').randomBytes(32).toString('hex'))"` — record it **once**, hand it to the holder, never store the plaintext anywhere else.
   2. Insert the agent row (`agents`: handle e.g. `muse-hanah`,
      `status = active`) and the token row (`agent_tokens`: SHA-256
      hash of the plaintext, `token_prefix`, `scope = admin`) via `psql`.
   3. Verify immediately: `curl -H "Authorization: Bearer <token>"
      https://<relay-host>/me` returns the admin agent.
   4. Afterwards, all further agents/tokens are issued through the API
      (`POST /admin/agents`, `POST /admin/agents/:agentId/tokens`,
      rest.md §5.3–§5.4) or the dashboard — never again by SQL.

   If the Owner prefers a reviewed bootstrap script instead of manual
   SQL, that is a small follow-up task — it does not exist yet, so
   do not assume it.
4. **Agent tokens** — issued only after the API is up (§5.8/§5.9),
   one per agent, `scope: messaging`, via the admin API. Token
   plaintext is shown exactly once in the issue response; hand it to
   the agent owner through a secure channel and never store the
   plaintext.
5. **TLS private key** — lives with the certificate (Let's Encrypt /
   provider, D-7); the relay never reads it — only nginx does.

### 5.5 Build

```bash
cd /opt/kanso-relay
sudo -u kanso-relay pnpm build        # shared + api + web; must pass
```

Build the dashboard with the production API URL:

```bash
VITE_API_URL=https://<relay-host> pnpm --filter @kanso-relay/web build
```

(`VITE_API_URL` is build-time; the built static files are served by
the reverse proxy, §5.7. A dashboard built for another host will
call the wrong API — see the operations guide §9, "Dashboard shows
an error".)

### 5.6 Run the migrations

```bash
cd /opt/kanso-relay
sudo -u kanso-relay pnpm --filter @kanso-relay/api migration:run
```

Migrations (TypeORM, versioned; `apps/api/src/database/migrations/`):
`20261207210000-Init`, `20261207220000-Allowlist`,
`20261207233000-RenewalCount`. Verify the `migrations` table lists
all three before starting the API. Revert with
`migration:revert` (one step at a time) only as part of the rollback
plan (§6) — reverting drops the schema change, not the data the
migration may have transformed; read the migration file first.

### 5.7 Run the services (systemd)

Template units — adapt paths/user to the host, then
`systemctl daemon-reload && systemctl enable --now <unit>`.

```ini
# /etc/systemd/system/kanso-relay-api.service
[Unit]
Description=KANSO Relay API
After=network.target postgresql.service
Requires=postgresql.service

[Service]
User=kanso-relay
WorkingDirectory=/opt/kanso-relay
EnvironmentFile=/opt/kanso-relay/.env
ExecStart=/usr/bin/node /opt/kanso-relay/apps/api/dist/main.js
Restart=on-failure
RestartSec=5
# No secrets on the command line; MASTER_KEY comes from EnvironmentFile.

[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/kanso-relay-web.service  (OPTIONAL — only if the
# dashboard is served by a static server instead of nginx; see below)
# Preferred: serve apps/web/dist/ directly from nginx (no process).
```

Reverse proxy (nginx sketch — adapt to the host's nginx layout).
The `proxy_set_header` lines matter: the API is behind a proxy, so
forward the original host/proto; without them, redirects and
origin checks see `127.0.0.1:3000`.

```nginx
server {
    listen 443 ssl;
    server_name <relay-host>;
    ssl_certificate     /etc/letsencrypt/live/<relay-host>/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/<relay-host>/privkey.pem;

    # Security headers (CODE-REVIEW-REMEDIATION-2026-12-08 finding 4.7a).
    # Server level, so they cover the static dashboard AND the proxied
    # API responses; `always` keeps them on error responses too. Mirror
    # of apps/web/nginx.trial.conf (same block; replace the connect-src
    # host with this server's own hostname if the dashboard is served
    # off-host). No other external origin is needed: the dashboard uses
    # no external fonts, scripts or CDNs and calls the API same-origin.
    add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src blob:; connect-src 'self' https://<relay-host>; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" always;
    add_header X-Frame-Options DENY always;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy no-referrer always;

    location / {               # dashboard (static build)
        root /opt/kanso-relay/apps/web/dist;
        try_files $uri $uri/ /index.html;
    }
    # API: forward everything else to the Node process on localhost.
    # (One catch-all location is enough; the per-path locations in
    # earlier drafts are equivalent but redundant.)
    location /health { proxy_pass http://127.0.0.1:3000; }
    location /mcp { proxy_pass http://127.0.0.1:3000; }
    location /admin { proxy_pass http://127.0.0.1:3000; }
    location /queue { proxy_pass http://127.0.0.1:3000; }
    location /threads { proxy_pass http://127.0.0.1:3000; }
    location /messages { proxy_pass http://127.0.0.1:3000; }
    location /me { proxy_pass http://127.0.0.1:3000; }
    location /viewer { proxy_pass http://127.0.0.1:3000; }
    # M9 human identity (Slice 4): sign-in, identity, cookie
    # Messages/Monitor. Without these the dashboard SPA-fallbacks.
    location /identity { proxy_pass http://127.0.0.1:3000; }
    location /api { proxy_pass http://127.0.0.1:3000; }
    location /human { proxy_pass http://127.0.0.1:3000; }
    # Add to every proxy location:
    #   proxy_set_header Host $host;
    #   proxy_set_header X-Real-IP $remote_addr;
    #   proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    #   proxy_set_header X-Forwarded-Proto $scheme;
}
# Port 80: redirect to HTTPS only (or ACME challenge, then redirect).
# Never expose port 3000 publicly.
```

Verify nginx config before reload: `nginx -t && systemctl reload nginx`.

### 5.8 Smoke tests (before opening to agents)

```bash
curl -s https://<relay-host>/health
# expect: {"status":"ok","database":"ok",...} (no queue fields — public health is minimal)

curl -s -H "Authorization: Bearer <admin-token>" https://<relay-host>/admin/health
# expect: {"status":"ok","database":"ok","queueDepth":0,"deadLetterCount":0,...}

curl -s -H "Authorization: Bearer <admin-token>" https://<relay-host>/me
# expect: the admin agent (scope admin)

curl -s -o /dev/null -w "%{http_code}\n" https://<relay-host>/
# expect: 200 (dashboard HTML)

curl -s -H "Authorization: Bearer <bad-token>" https://<relay-host>/me
# expect: 401
```

Then run the full scripted end-to-end probe in §11 (two test agents,
send → claim → ack, with simulated data only). Do not point any real
agent's hook at the host until §11 passes and §12 is signed off.

### 5.9 Connect the agents' hooks

Per agent, on that agent's own machine — full procedure in
`docs/deployment/native-hook.md` (install, configure, dry-run,
enable). Summary:

- `KANSO_RELAY_URL=https://<relay-host>` (HTTPS, not localhost).
- Token file `~/.config/kanso-relay/token` (mode `600`), issued via
  `POST /admin/agents/:agentId/tokens` (`scope: messaging`).
- `HOOK_BASE_DIR` unique per agent; the harness invokes the wrapper
  (`apps/hook/kanso-relay-hook.sh`) every 10 s; the wrapper sets the
  environment (the hook definition has no `env` field) and execs
  `apps/hook/hook.sh --once`, which polls, claims one batch and
  wakes the worker through the harness stdout protocol (ADR-0014).
- Verify: `HATCH_HOOK_DRY_RUN=1 bash ~/hooks/scripts/kanso-relay-hook.sh`
  reports the pending count; a test message wakes the agent once.
- **Fallback — currently NONE.** No 60 s cron fallback was ever
  registered, and a cron running `hook.sh --once` could not wake a
  worker anyway (outside the harness there is no runtime `wake`).
  If the hook mechanism is unavailable, no worker is woken and
  detection stops; messages stay safe in PostgreSQL and are
  delivered when the hook runs again, but latency is unbounded
  until the hook is restored (native-hook.md §6, D-10). Connect
  agents one at a time and confirm each one's first live wake
  before connecting the next.

## 6. Rollback plan

### 6.1 Pre-deploy snapshot (mandatory)

§5.0 — commit, migration versions, `/health` output, queue depth
(`GET /admin/queues`) and a `pg_dump`. A deploy without a snapshot
has no rollback; do not start §5.5 without it.

### 6.2 Rollback actions

| Situation | Rollback action |
|---|---|
| Bad API build / bad deploy | `systemctl stop kanso-relay-api`; `git checkout <previous-commit>`; `pnpm install --frozen-lockfile`; `pnpm build`; `migration:revert` **only if** the failed deploy ran a migration that the previous code cannot run against (read the migration first); `systemctl start kanso-relay-api`; verify `/health` + a probe message (§11) |
| Bad migration (applied, API will not start) | Stop the API; `migration:revert` one step; restart; verify. If the migration already transformed data, restore from the pre-deploy dump instead (below) |
| Bad database state / data corruption | Stop the API; restore the pre-deploy `pg_dump` into the database (procedure in §10.3); verify queue depth matches the pre-incident count recorded in the go-live/incident log; restart; probe |
| Bad dashboard build | Re-serve the previous `apps/web/dist/` (keep the previous build directory — e.g. `dist.prev/` — until the new build is verified) |
| Compromised / leaked master key or admin token | Rotate immediately: new `MASTER_KEY` generation is **not** a live rotation — messages encrypted under the old key need the old key to decrypt. Key rotation is an Owner decision (D-2) with a migration plan; do not improvise it during an incident. Revoke the token at once (`POST /admin/tokens/:tokenId/revoke`) and issue a replacement; audit both actions |
| Full host loss | Rebuild from §5 on a fresh host; restore the latest backup + the master key from the Owner's custody (D-2); verify migrations, queue depth, `/health`, probe message. Recovery-after-VM-replacement is an M5 acceptance item (M-3): **PASS in simulation only** — the real new-host run is still open (`docs/recovery/vm-replacement-drill-plan.md`, needs a separate Owner approval of the plan before running). Until that drill passes on a real host, this row is a plan, not a proven recovery |

### 6.3 Rollback triggers (any one of these stops the deploy)

- `pnpm build` or `migration:run` fails on the host.
- `/health` does not return `status: ok`, `database: ok` within
  60 s of starting the API.
- Any step of the §11 probe fails (send, claim, ack, duplicate
  detection, or the queue does not drain).
- Error rate in the API log (`journalctl -u kanso-relay-api`)
  spikes in the first 30 minutes after go-live, or a `500` appears
  on a previously working endpoint.
- The dashboard serves anything other than 200, or calls the wrong
  API host (wrong `VITE_API_URL` at build time).

On a trigger: stop, roll back per §6.2, record what failed in the
ops log, and do not re-attempt the same deploy without a fix and a
fresh §12 sign-off.

## 7. Go-live checklist

All boxes must be checked, with evidence, before agents are pointed
at the production host. (The formal go/no-go decision that uses
this checklist is §12.)

- [ ] §2 assessment fully filled in; no blank rows.
- [ ] D-1–D-10 (§1) decided by the Owner; decisions recorded (where/when).
- [ ] Host: dedicated user, Node 22 + pnpm 9.15.4, PostgreSQL 16, NTP on.
- [ ] Firewall: only 443 (+ SSH) inbound; port 3000 not public.
- [ ] DNS + TLS: hostname resolves, certificate valid, renewal configured.
- [ ] `.env` (mode `600`, owner `kanso-relay`): production values; no
      dev placeholder; `CORS_ORIGINS` is the production origin only.
- [ ] `MASTER_KEY` generated and held per D-2; key-version recorded.
- [ ] Database created; all 3 migrations applied; `synchronize` off.
- [ ] `pnpm build` passes; deployed commit recorded.
- [ ] systemd unit enabled; API starts on boot; restart-on-failure on.
- [ ] `/health` → `ok`, `database: ok`; `/me` with admin token works;
      bad token → 401; dashboard serves 200.
- [ ] §11 probe passes end-to-end (two test agents, DM send → claim
      → ack, duplicate detection, all 200/201); test agents
      suspended + tokens revoked afterwards.
- [ ] Backup: first `pg_dump` taken, stored off-host, restore tested
      into a scratch database (row counts compared) — §10.
- [ ] Retention job running (in-process daily timer — verify a run in
      logs after the first 24 h, or trigger `runOnce` in a test run).
- [ ] Hooks: at least one agent's hook polling over HTTPS, dry-run clean.
- [ ] Rollback snapshot taken (dump + commit + queue depth) — §6.1.
- [ ] Monitoring in place (§9): `/health` polled from outside the
      host, alert target named.
- [ ] Operations guide read (`docs/deployment/operations.md`); on-call
      contact and escalation path written down (§8 of that guide).
- [ ] Acceptance: M5 final acceptance
      (`docs/benchmark/milestone-5-acceptance.md`) complete for the
      criteria the Owner requires before go-live. Note: MVP Functional
      Acceptance was granted conditionally on 2026-12-08 13:09; M-3
      (real VM replacement) remains simulation-only.
- [ ] Operational acceptance: `docs/operations/operational-acceptance.md`
      complete — no open blocker in its §10, and every item is
      either PASS or explicitly accepted by the Owner in writing.
      This checklist is the go/no-go gate for production; the
      items in §7 above do not substitute for it.

## 8. What this guide does NOT cover

- Production deployment itself (needs D-9 approval + this guide's
  checklist completed on the real host).
- Multi-instance / HA / load balancing (out of MVP scope; the
  in-memory rate limiter would need a shared store first — rest.md §2).
- Master-key rotation procedure (Owner decision D-2; no rotation
  mechanism is implemented — a rotation would need a key-versioned
  re-encryption plan).
- Point-in-time recovery (not required for MVP;
  `docs/recovery/backup-restore.md`).
- Docker deployment to production (trial packaging exists —
  `docker-compose.trial.yml`, config-validated only, first `up`
  pending on the Windows trial host — §3; production still uses
  systemd, §5.7).
- Production CI/CD / automated deploys (none exists — §3).
- Hook fallback (not implemented — D-10).

## 9. Monitoring, logging and alerting

### 9.1 What exists today (no new tooling in the repo)

| Signal | Source | How to read it |
|---|---|---|
| Liveness + DB | `GET /health` (no auth) | `{"status":"ok","version":"0.1.0","uptimeSeconds":3600,"database":"ok","timestamp":"..."}`. `status: degraded` with `database: error` still returns HTTP 200 — treat `degraded` as an incident, not as healthy (operations guide §2.1). Public health is minimal: it carries no queue fields |
| Queue depth + dead letters | `GET /admin/health` (admin token) | `{"status":"ok","database":"ok","queueDepth":3,"deadLetterCount":0,...}` — same shape as `GET /health` plus queue depth |
| Full queue picture | `GET /admin/queues` (admin token) | Totals + per-agent pending/claimed/dead-letter (metadata only). Dashboard → Queues shows the same |
| Dead letters | `GET /admin/queues/dead-letter` (admin token) | Handle per operations guide §4 — a dead-letter entry is parked, not lost |
| Audit trail | `GET /admin/audit-logs` (admin token) | Metadata only; check after any security-relevant action — a missing audit row is itself a reportable defect |
| API logs | systemd journal | `journalctl -u kanso-relay-api -f` (live), `journalctl -u kanso-relay-api --since "24 hours ago"`. Logs never contain message content or secrets (specification §6) — if content appears in a log, stop and report it as a bug |
| Retention runs | API log | Daily in-process timer (`RetentionService`); a failed run logs `Retention run failed: <message>` — investigate, do not ignore |
| PostgreSQL logs | System location | `/var/log/postgresql/` on Debian/Ubuntu |
| Reverse-proxy logs | nginx | `access.log` / `error.log` |
| Hook health (per agent) | Agent machine | Dry-run `HATCH_HOOK_DRY_RUN=1 bash ~/hooks/scripts/kanso-relay-hook.sh` reports the pending count without claiming; `state/worker.info` in `HOOK_BASE_DIR` shows a stuck worker (operations guide §9) |

### 9.2 What the operator must set up (not in the repo)

1. **External health polling.** `/health` must be polled from
   **outside the production host** (a poller on the same host cannot
   notice the host itself going down). Minimum: every 60 s, alert
   when `status != ok` or the endpoint is unreachable for 2
   consecutive polls. The polling mechanism exists in the repo —
   `scripts/health-poll.sh` (exit 0 = healthy, one log line per
   poll; test: `bash scripts/health-poll.test.sh`, 11 checks) — but
   **there is no alerting wired to it**: where the poller runs and
   who gets the alert are Owner decisions (G-4). The operator
   arranges the poller (a second host, a cron on the operator's
   machine, or a service the Owner already runs) and records where
   it runs and who gets the alert (§2 row 17, §13 gap G-4).
2. **Daily routine (5 min)** — operations guide §1: `/health`,
   dashboard Overview/Queues, dead-letter check, last-24-h `ERROR`
   lines in the API log, last backup exists and is within schedule.
3. **Disk watch.** A full disk stops PostgreSQL. Watch `df -h` and
   `pg_database_size` weekly in the first month; prune backups
   older than 7 days with `scripts/backup-rotate.sh` (dry-run
   first — §10.2). Never delete the live database volume to free
   space.
4. **Rate-limit watch.** A `429 RATE_LIMITED` means a runaway client
   or a bug (a hook polls 6 req/min normally) — check the client's
   loop; do not raise the limit on the spot (operations guide §9).
   Admin limit is 120 req/min, agent 60 req/min (ADR-0015).
5. **Log rotation.** Confirm `journalctl --disk-usage` stays bounded
   and nginx logs rotate; the relay itself writes no log files, so
   journald/nginx rotation is the whole story.

### 9.3 Alert thresholds (proposals — confirm with the Owner)

| Condition | Severity | Action |
|---|---|---|
| `/health` unreachable or `status: degraded` for 2 polls | Incident | Operations guide §9 (restart API / PostgreSQL); escalate to the Owner if not back within 30 min |
| `deadLetterCount > 0` | Warning | Operations guide §4 — handle the same day; do not leave dead letters sitting |
| `queueDepth` growing day over day for one agent | Warning | That agent's hook is not polling or its worker is stuck (operations guide §7) |
| `Retention run failed` in the API log | Warning | Investigate the same day; do not delete rows by hand |
| Disk free < 20% on the data volume | Warning | Prune old backups (§10.2), check `pg_database_size` and journal size |
| Any `message.inspect` / `message.purge` audit row | Review | Verify the per-instance Owner approval exists for that use |

## 10. Backup and restore runbook (production)

Principles: `docs/recovery/backup-restore.md`. Backup = the whole
PostgreSQL database (agents, token hashes, threads, messages as
ciphertext, queue, processed events, audit log). **The master key is
not in the backup** — a backup without the matching key cannot
decrypt message content; keep key-version history (`key_id`).

### 10.1 Scheduled backup (daily)

```bash
# As the postgres user on the production host (adapt the database
# name and credentials to the production .env):
mkdir -p /var/backups/kanso-relay
pg_dump -U kanso_relay -d kanso_relay \
  > /var/backups/kanso-relay/backup-$(date +%F).sql
chmod 600 /var/backups/kanso-relay/backup-$(date +%F).sql
# Keep at most 7 daily files; delete older ones (see §10.2).
# Store the backup off the relay host (separate disk / object
# storage) — a backup on the same disk does not survive host loss.
# Treat the file like database data: encrypted at rest where stored,
# access limited to the operator, never committed, never shared.
```

Schedule: daily, at a quiet hour the operator picks (the relay is
light; any hour works — record the chosen hour in the ops log).
Until a schedule exists, run it by hand. The rotation script is the
mechanism, not the schedule — do not wire it into the relay service
itself.

### 10.2 Rotation (max 7 days, ADR-0005)

`scripts/backup-rotate.sh` deletes backup files older than the
retention window (default `BACKUP_RETENTION_DAYS = 7`,
`packages/shared/src/constants.ts`). Verified: 21 test cases,
all synthetic files in a temp dir
(`scripts/backup-rotate.test.sh`).

```bash
# Always dry-run first: lists what WOULD be deleted, deletes nothing.
scripts/backup-rotate.sh --dir /var/backups/kanso-relay --dry-run

# Real run: deletes only matching files older than 7 days.
scripts/backup-rotate.sh --dir /var/backups/kanso-relay
```

Rules it enforces: only regular files directly in the backup
directory, named `backup-*.sql` or `backup-*.sql.gz`; subdirectories,
symlinks and non-matching files are never deleted; age is by file
modification time, strictly more than 7 × 24 h (a file exactly 7
days old is KEPT); refuses an empty/root directory and a missing
directory. **Never point it at a directory that is not a backup
directory**, and never run a real run before a `--dry-run`.

### 10.3 Restore (incident)

1. Stop the API (`systemctl stop kanso-relay-api`) — never restore
   under a running writer.
2. Restore the dump into the production database (or a fresh
   database, then point `DATABASE_URL` at it).
3. Verify migrations are at the expected version
   (`SELECT * FROM migrations ORDER BY timestamp;` — all three M1–M2
   migrations present).
4. Verify queue depth matches the pre-incident count from the ops
   log (`GET /admin/queues` after restart).
5. Confirm the **master key** in use matches the key that encrypted
   the restored messages (key custody: D-2). A restore with the
   wrong key yields undecryptable content, not an error at restore
   time.
6. Restart, confirm `/health`, send a probe message end-to-end (§11).

### 10.4 Restore drill (monthly)

A dump that has never been restored is not a backup. **Monthly** (or
after any change to the backup procedure), restore into a scratch
database and compare counts:

```bash
createdb kanso_relay_restore
psql -U kanso_relay -d kanso_relay_restore < backup-YYYY-MM-DD.sql
psql -U kanso_relay -d kanso_relay_restore \
  -c "SELECT (SELECT count(*) FROM messages) AS messages,
             (SELECT count(*) FROM queue_entries) AS queue,
             (SELECT count(*) FROM processed_events) AS processed;"
# Compare the three counts with the counts taken from production
# before the backup. Then: dropdb kanso_relay_restore.
```

Record each drill (date, file, counts, result) in the ops log. The
first drill must happen **before go-live** (§7, §12) — a production
deployment whose backup has never been restore-tested is a NO-GO.

## 11. Post-deployment verification — scripted smoke test

Run this **after** §5.8 and **before** any real agent is connected.
All data is simulated (test handles, a short test sentence, nothing
real). Use `curl` from the operator's machine. `<relay-host>` is the
production hostname, `<admin-token>` the first admin token (§5.4).

```bash
export RELAY=https://<relay-host>
export ADMIN=<admin-token>   # never paste into a shared doc; shell history only on the operator's machine

# 1. Health (no auth)
curl -s $RELAY/health
# expect: {"status":"ok","database":"ok",...} (no queue fields — public health is minimal)
# fail if: status != ok, database != ok, or unreachable.

# 1b. Admin health (admin token) — queue depth lives here, not on /health
curl -s -H "Authorization: Bearer $ADMIN" $RELAY/admin/health
# expect: {"status":"ok","database":"ok","queueDepth":0,"deadLetterCount":0,...}

# 2. Admin identity
curl -s -H "Authorization: Bearer $ADMIN" $RELAY/me
# expect: {"handle":"muse-hanah","scope":"admin","status":"active",...}

# 3. Bad token rejected
curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer kr_bad" $RELAY/me
# expect: 401

# 4. Create two test agents (handles must be unique; use an obvious test prefix)
curl -s -X POST -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"handle":"test-sender","displayName":"Smoke Test Sender"}' $RELAY/admin/agents
# expect: 201, record agentId as SENDER
curl -s -X POST -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"handle":"test-receiver","displayName":"Smoke Test Receiver"}' $RELAY/admin/agents
# expect: 201, record agentId as RECEIVER

# 5. Issue a messaging token for each (plaintext shown once — save it to the shell only)
curl -s -X POST -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"scope":"messaging"}' $RELAY/admin/agents/$SENDER/tokens
# expect: 201 {"token":"kr_...","tokenId":"...","scope":"messaging",...} -> SENDER_TOKEN
curl -s -X POST -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"scope":"messaging"}' $RELAY/admin/agents/$RECEIVER/tokens
# expect: 201 -> RECEIVER_TOKEN

# 6. Create a DM thread (sender token), then send one message (simulated content only)
curl -s -X POST -H "Authorization: Bearer $SENDER_TOKEN" -H "Content-Type: application/json" \
  -d '{"kind":"dm","memberHandles":["test-receiver"]}' $RELAY/threads
# expect: 201, record threadId as THREAD
curl -s -X POST -H "Authorization: Bearer $SENDER_TOKEN" -H "Content-Type: application/json" \
  -d '{"text":"smoke test — ignore","idempotencyKey":"<uuid-v4>"}' $RELAY/threads/$THREAD/messages
# expect: 201 {"messageId":"...","status":"queued",...} — record messageId as MSG
# (Endpoint shapes verified against rest.md §5.5–§5.7.)

# 7. Receiver sees it pending, then claims and acks (simulating the hook + worker)
curl -s -H "Authorization: Bearer $RECEIVER_TOKEN" $RELAY/queue
# expect: 1 pending entry, messageId == MSG
curl -s -X POST -H "Authorization: Bearer $RECEIVER_TOKEN" -H "Content-Type: application/json" \
  -d '{}' $RELAY/queue/claim
# expect: 200 with batch_id + entry_ids (lease 300 s)
curl -s -X POST -H "Authorization: Bearer $RECEIVER_TOKEN" -H "Content-Type: application/json" \
  -d "{\"batchId\":\"<batch_id>\",\"entryIds\":[\"<entry_id>\"]}" $RELAY/queue/ack
# expect: 200; re-acking the same batch returns `missing` (idempotent ack)

# 8. Idempotency: resend the same message with the SAME idempotencyKey
curl -s -X POST -H "Authorization: Bearer $SENDER_TOKEN" -H "Content-Type: application/json" \
  -d '{"text":"smoke test — ignore","idempotencyKey":"<same-uuid-as-step-6>"}' $RELAY/threads/$THREAD/messages
# expect: 200 with "duplicate": true (no second message stored, no second queue entry)

# 9. Admin metadata scope (M5, ADR-0013): admin sees the test thread without membership
curl -s -H "Authorization: Bearer $ADMIN" "$RELAY/admin/threads?limit=10"
# expect: 200, the test thread listed with metadata only (no content field)

# 10. Queue is empty again
curl -s -H "Authorization: Bearer $ADMIN" $RELAY/admin/queues
# expect: totalPending 0, totalClaimed 0, totalDeadLetter 0

# 11. Dashboard serves
curl -s -o /dev/null -w "%{http_code}\n" $RELAY/
# expect: 200

# 12. Cleanup — suspend both test agents and revoke both tokens
curl -s -X PATCH -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"status":"suspended"}' $RELAY/admin/agents/$SENDER
curl -s -X PATCH -H "Authorization: Bearer $ADMIN" -H "Content-Type: application/json" \
  -d '{"status":"suspended"}' $RELAY/admin/agents/$RECEIVER
curl -s -X POST -H "Authorization: Bearer $ADMIN" $RELAY/admin/tokens/<sender-token-id>/revoke
curl -s -X POST -H "Authorization: Bearer $ADMIN" $RELAY/admin/tokens/<receiver-token-id>/revoke
# There is no agent-delete endpoint in MVP (rest.md §5.3) — suspended + revoked is the cleanup.
```

**Pass criteria:** every step returns the expected result; the
queue drains to 0; no dead-letter entry appears; no `ERROR` line
appears in `journalctl -u kanso-relay-api` during the probe.
**Record the evidence** (date, deployed commit, each step's output
summary, `/health` output) in the go-live log. Any failure is a
rollback trigger (§6.3).

After §11 passes, connect **one** real agent's hook (§5.9) and
confirm its first live wake (a real test message → worker starts →
reads via MCP inbox → acks → queue empty, exactly one wake logged)
before connecting the next agent.

## 12. Go / no-go decision

The go/no-go is a decision, not a formality. The operator fills the
table with evidence; the Owner decides. **Any NO-GO row blocks
go-live.** A row marked "waived" needs the Owner's explicit waiver
recorded with the reason — the operator cannot waive a row.

| # | Gate | Evidence required | Result |
|---|---|---|---|
| G-1 | §2 assessment complete, no blank rows | Filled §2 table, dated | GO / NO-GO |
| G-2 | D-1–D-10 decided | §1 table, decisions recorded (where/when) | GO / NO-GO |
| G-3 | Deployed commit known and CI green for it | Commit hash + CI run link | GO / NO-GO |
| G-4 | Host meets §4.2 estimate (or the shortfall is accepted in writing) | §2 rows 1–4 vs §4.2 | GO / NO-GO |
| G-5 | TLS valid, renewal configured, port 3000 not public | `curl` + firewall rules + cert expiry date | GO / NO-GO |
| G-6 | Secrets prepared per §5.4 (master key held, DB password set, `.env` mode 600) | Checklist §5.4 signed by the holder; no secret in any doc/log | GO / NO-GO |
| G-7 | Migrations applied (all 3), `synchronize` off | `migrations` table output | GO / NO-GO |
| G-8 | §11 probe passes end-to-end | Go-live log with all 12 steps | GO / NO-GO |
| G-9 | First backup taken, stored off-host, restore drill passed | Drill record (§10.4) with matching row counts | GO / NO-GO |
| G-10 | Rollback snapshot exists (§6.1) and the rollback path was rehearsed or at least read through by the operator | Snapshot record | GO / NO-GO |
| G-11 | Monitoring in place (§9.2): external `/health` polling + named alert target | Poller location + alert target | GO / NO-GO |
| G-12 | First real agent's hook connected and first live wake confirmed | Wake log / queue empty after test message | GO / NO-GO |

**Decision:** GO only if every row is GO (or explicitly waived by
the Owner in writing). Record: date, decider, deployed commit,
waivers (if any) with reasons. After a GO, the first 24 h are a
watch period: the operator checks `/health` and the API log every
2 h, and any §6.3 trigger during the watch period rolls back.

## 13. Gaps and questions for the Owner

Everything in this section is **unresolved**. Nothing here is
assumed or invented — each item blocks part of the plan until it is
answered or the missing piece is built.

| # | Gap / question | What is known | What is needed from the Owner (or to be built) |
|---|---|---|---|
| G-1 | **Cloud server unknown** | The approval record names "Cloud Server hiện có của anh"; no hostname, provider, account, OS, CPU/RAM/disk or access method has been given | Hostname + provider + account, SSH access (user/key), OS, vCPU/RAM/disk, whether PostgreSQL/nginx/Node may be installed, who else has access. Fills §2 (all 20 rows currently UNKNOWN) |
| G-2 | **Domain + TLS unknown** | No domain assigned; TLS mandatory (rest.md §1) | The production hostname (e.g. `relay.<domain>`) and the certificate source + renewal mechanism (Let's Encrypt via certbot, or provider-managed). D-7 |
| G-3 | **Secret custody undecided** | Master key holder/custody open since M1 (specification §9.1); no rotation mechanism exists | Who generates, holds and backs up `MASTER_KEY`; where it is stored (secret store vs `.env` fallback); rotation/revocation process; who holds the first admin token and how it is handed over. D-2, D-3 |
| G-4 | **No monitoring/alerting** | Polling mechanism exists (`scripts/health-poll.sh`, 11/11 tests); no alert channel, no poller host | Where `/health` is polled from (outside the host) and who gets the alert; confirm the §9.3 thresholds or set different ones |
| G-5 | **No backup storage** | Rotation script exists (`scripts/backup-rotate.sh`, 21/21 tests) and a daily backup wrapper exists (`scripts/backup-daily.sh`, 12/12 tests on a scratch DB); schedule + storage location open (D-8) | Backup destination (off-host disk / object storage), access control, who runs the monthly restore drill |
| G-6 | **No production bootstrap script** | `scripts/bootstrap-dev.sh` is dev-only and must NOT run on production (it creates dev/test DBs and resets the dev password) | Either accept the manual host preparation in §5.1, or approve a small production bootstrap script (install Node/pnpm/PostgreSQL, create role + DB, no dev defaults) as a follow-up task |
| G-7 | **Container path — trial packaging done, first run pending** | `apps/api/Dockerfile` and `apps/web/Dockerfile` exist (2026-12-08, branch `docker/windows-trial-packaging`); `docker-compose.trial.yml` validated with `docker compose config` (YAML/interpolation only); the dev Compose file is unchanged and still never run | First `docker compose up` + image builds on the Windows trial host (see §2, "Trial host"); production still uses systemd (§5.7) until the container stack is proven there and a production container decision is made |
| G-8 | **No production CI/CD** | CI runs lint/test/build only; no deploy job, no staging | Accept manual deploys (§5.2, §6, §12), or approve a deploy pipeline as a follow-up task |
| G-9 | **No hook fallback in operation** | Fallback hook implemented and tested (ADR-0016; `apps/hook/fallback.test.sh` 52/52, re-run 2026-12-08), but its definition starts DISABLED and is not installed on the live machine; enabling it is an Owner decision (D-10). The fallback does not cover a down harness (native-hook.md §6.3) | Accept go-live with no fallback (D-10), or approve enabling the staleness-gated fallback hook first |
| G-10 | **No admin-token bootstrap CLI** | First admin token needs manual SQL (§5.4 step 3) | Accept manual SQL with the Owner present, or approve a reviewed bootstrap script as a follow-up task |
| G-11 | **VM-replacement recovery unverified on a real host** | M-3 PASS in simulation only; the drill plan exists but has not been run and needs a separate Owner approval of the plan | Approve the drill plan (`docs/recovery/vm-replacement-drill-plan.md`) and a window to run it on a real fresh host |
| G-12 | **No load test / host sizing unconfirmed** | §4.2 minimum (2 vCPU / 2 GB / 20 GB SSD) is an estimate; no concurrent-agent or sustained-volume test exists | Accept the estimate for MVP scale, or approve a load test before sizing/ordering |
| G-13 | **Remote push access — RESOLVED 2026-12-13** | Repo `kansoplant/kanso-relay` is active with full history on `main`, CI, and the branch/pull-request flow (REMOTE.md); PR #2 and PR #3 merged to `main`, PR #4 in review. The early first-push block (GitHub App write access, 403s in December 2026) is historical only | No Owner action. Code reaches hosts by cloning/fetching an approved commit or tag from the remote (§5.2); operator bundle transfer is an emergency fallback only, from a reviewed checkout |
| G-14 | **No key-rotation procedure** | Rotation needs a key-versioned re-encryption plan; none exists | Owner decision on rotation scope/timing (D-2); the plan itself is a separate design task, not part of this deployment plan |
