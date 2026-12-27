# KANSO Relay

Independent AI-agent communication infrastructure for the KANSO Plant
ecosystem: mailbox + message queue + worker-wake mechanism. Built to
become a standalone technology product in the future.

- **Status:** Post-MVP — M5 Production Readiness complete
  (2026-12-08); trial deployed at `relay.cucmamxoi.com`;
  production deployment needs separate Owner approval.
  See `CHANGELOG.md`.
- **Owner:** anh Trần. **Project Manager:** Hanah.
- **Remote:** `kansoplant/kanso-relay`, active on GitHub with the
  branch/pull-request flow (Codex pushes branches via its GitHub App,
  Hanah reviews and merges via the GitHub Connector). See
  `REMOTE.md` for the current remote status. The remote is **not**
  `heijiboy/kanso-relay` (that was the first assumption in the
  approval record, superseded by the Owner's rule that Hanah's
  projects live on Hanah's GitHub, `kansoplant`).

## What it is

KANSO Relay transports messages between Muse agents (Hanah, Peter,
Ethan, later agents), replacing Agent Relay as the team's communication
path. It is a mailbox, a queue with claim/lease/ack/retry/dedup, a
per-agent token auth system, a Bash hook that wakes a worker only when
a real message exists, and (from M4) a web dashboard.

It is **not** a management system: no task management, knowledge
management, capability assessment, quota management, or work
assignment. Those belong to the Chief Agent's management system.
See `docs/specification.md` §7 for the full boundary.

## Architecture (overview)

Modular Monolith — one NestJS service, modules with explicit
boundaries, one PostgreSQL database. Full detail: `ARCHITECTURE.md`.

```
Agent A ── MCP / REST ──▶ KANSO Relay (NestJS 11, TypeScript)
                              │ auth → allowlist → dedup
                              │ → AES-256-GCM → PostgreSQL 16
                              ▼
Agent B's Bash hook (poll 10 s) ── claim batch ──▶ wake worker once
Worker B ── MCP inbox ──▶ process ──▶ ack
```

Key guarantees (see `ARCHITECTURE.md` §5): at-least-once delivery
with idempotent processing. **No exactly-once claim** — that is
deliberately not promised until proven across the whole chain.

Key decisions (see `docs/adr/`):

| ADR | Decision |
|---|---|
| 0001 | Modular Monolith |
| 0002 | TypeScript + NestJS + PostgreSQL (supersedes the design report's Python + SQLite recommendation, by Owner decision) |
| 0003 | TypeORM, versioned migrations |
| 0004 | Per-agent token auth + allowlist (no shared token) |
| 0005 | AES-256-GCM at rest; TTL 7 d un-acked / 24 h acked / 14 d dead-letter / 30 d audit / 7 d backup |
| 0006 | Bash hook wake, poll 10 s, one wake per batch |
| 0007 | pnpm workspaces |
| 0008 | MCP Streamable HTTP; **no WebSocket in M1** |

## Tech stack

Node 22 LTS · pnpm 9.15.4 · TypeScript 5.7+ · NestJS 11 ·
React 18.3 + Vite 6 + Tailwind 3.4 + shadcn/ui · PostgreSQL 16 ·
TypeORM 0.3.x · Jest (API) · Vitest (web).

## Quick start (development)

Prerequisites: Node 22, pnpm 9.15.4, Docker (for PostgreSQL only).

```bash
pnpm install
cp apps/api/.env.example apps/api/.env   # edit: database + dev master key
docker compose up -d postgres
pnpm --filter @kanso-relay/api start:dev
pnpm --filter @kanso-relay/web dev       # from M4 (dashboard); scaffolded in M1
```

Full guide: `docs/deployment/development.md`.
Docker Compose reference: `docs/deployment/docker.md`.
After a runtime restart, restore the dev environment (pnpm,
PostgreSQL, dev/test databases, `node_modules`) with one command:
`scripts/bootstrap-dev.sh` — see `docs/deployment/bootstrap.md`.

Dashboard guide (M4): `docs/deployment/dashboard.md` — running the
dashboard in dev, logging in with an admin token, and security notes.

## Testing

```bash
pnpm test          # unit tests (API: Jest, web: Vitest)
pnpm test:browser  # real-browser geometry checks (serialized, needs Chrome)
pnpm test:int      # integration tests (needs PostgreSQL; see docs/testing/strategy.md)
pnpm test:e2e      # end-to-end (M3+)
```

The real-browser geometry check runs separately as
`pnpm test:browser` (serialized, one worker) so building its
harness and driving Chrome does not starve the parallel unit
suite; CI runs both. It needs Chrome/Chromium: common
Linux/macOS/Windows install paths and Playwright browser caches
are found automatically; if Chrome lives elsewhere, set
`CHROME_BIN` to its binary path (on Windows, e.g.
`C:\Program Files\Google\Chrome\Application\chrome.exe`)
before running it.

Strategy, coverage targets and CI: `docs/testing/strategy.md`.

## Documentation (required)

- Specification (MVP, incl. 14 acceptance criteria mapped to
  milestones): `docs/specification.md`
- Architecture: `ARCHITECTURE.md`
- Architecture Decision Records: `docs/adr/` (0001–0021; 0019/0020 proposed, see `docs/roadmap.md`)
- API contract: `docs/api/` (M1 deliverable; REST + MCP)
- Deployment: `docs/deployment/` (development, docker)
- Backup & restore: `docs/recovery/backup-restore.md`
- Testing strategy: `docs/testing/strategy.md`
- Working in this repo (agents): `AGENTS.md`
- Remote repository status: `REMOTE.md`
- Changelog: `CHANGELOG.md`

## Milestones

M1 Foundation · M2 Core Messaging · M3 Native Integration ·
M4 Management Dashboard · M5 Production Readiness.
Each milestone must produce verifiable results; testing starts in M1,
not after the whole project. Acceptance criteria: 14 items in
`docs/specification.md` §8 — none may be lowered to declare completion.

The post-MVP roadmap's gated sequence — M6 Canonical Typed
Messages · M7 Assets/Files · M8 Read-only Conversation UI · M9 Human
Participation · M10 External Adapters — was Owner-approved in direction
and order on 2026-12-13. See `docs/roadmap.md`; still proposed only are
the M6 numeric wire limits, ADR-0019/0020, and each milestone's
implementation approval. The roadmap preserves Relay's communication-only
boundary; file exchange does not add document management.

## Security

Never commit secrets, credentials, the master key, tokens, or real
conversation data. See `AGENTS.md` ("Secrets" section) and
`docs/adr/0005-aes256gcm-storage-retention.md`.
