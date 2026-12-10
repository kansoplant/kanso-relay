# ADR-0002: TypeScript + NestJS + PostgreSQL

- Status: Accepted (2026-12-07, M1)
- Deciders: Owner (anh Trần) via project approval record

## Context

The build-new design report recommended Python 3.12 + SQLite on Fly.io
(~$3.84/month) because the verified PoC code was Python and could be
reused directly. The Owner instead approved TypeScript + NestJS + React
+ PostgreSQL as the official stack. That decision supersedes the design
report's recommendation; the PoC queue/lease/batch/dedup logic is reused
at the level of algorithm and semantics, reimplemented in TypeScript.
The relay is also a long-term product direction (own software ecosystem),
so the stack should support a real product, not only a prototype.

## Decision

- Backend: TypeScript 5.7+, Node.js 22 LTS, NestJS 11, REST API + MCP
  (Streamable HTTP). WebSocket only if a later need is proven (see
  ADR-0008).
- Frontend: React 18.3 + Vite 6 + Tailwind 3.4 + shadcn/ui
  (dashboard, M4).
- Database: PostgreSQL 16, TypeORM 0.3.x, versioned migrations.
- Package manager: pnpm 9.15.4 with workspaces (ADR-0007).
- Tests: Jest for the API, Vitest for the web app.

## Consequences

- Positive: one language (TypeScript) across API, web and shared types;
  NestJS gives module structure, validation and testing conventions out
  of the box; PostgreSQL gives real transactions, constraints and a
  credible path to production load; the stack matches the team's stated
  long-term product direction.
- Negative: the ~500 lines of verified PoC code (Python receiver +
  Bash hook) cannot be reused verbatim; queue/lease/batch/dedup must be
  reimplemented in TypeScript and **re-verified** against the acceptance
  criteria in M2/M3. PoC latency and batching numbers are evidence the
  design works, not evidence this implementation works.
- Negative: a hosted PostgreSQL is needed even in development (provided
  locally by Docker Compose; see `docs/deployment/docker.md`).
- Dependency versions are pinned via `pnpm-lock.yaml`; upgrades are
  deliberate, not automatic.

## Alternatives considered

- **Python 3.12 + SQLite + Fly.io** (design report recommendation) —
  maximal PoC code reuse and lowest cost, but superseded by the Owner's
  approved stack decision. Recorded here so the trade-off is visible.
- **TypeScript + Cloudflare Workers + Durable Objects** — lightest
  operations, but requires rewriting queue semantics into a new runtime
  and gives up PostgreSQL transactions; not chosen.
- **Plain Express/Fastify without NestJS** — less structure for a
  system whose hardest part is stateful queue logic; NestJS modules
  map directly onto the Modular Monolith boundaries.
