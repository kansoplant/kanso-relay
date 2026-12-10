# ADR-0001: Modular Monolith

- Status: Accepted (2026-12-07, M1)
- Deciders: Owner (anh Trần) via project approval record; Hanah (PM)

## Context

KANSO Relay is communication infrastructure for a small team (initially
3 agents, a few dozen messages a day). It needs clear module boundaries,
testability and room to grow, but it does not have the scale, team size or
failure-isolation requirements that justify distributed services. The
approval record explicitly rules out over-engineering: no microservices,
Redis, Kubernetes or HA without proven need. The earlier build-new design
recommended a single Python service for the same reason (low load, one
failure domain mitigated by the sender outbox).

## Decision

Build KANSO Relay as a **Modular Monolith**: one deployable NestJS
service, internally divided into modules with explicit ownership and
boundaries (see `ARCHITECTURE.md` §2 and §4). One PostgreSQL database.
Modules communicate by in-process service calls, not by network.

## Consequences

- Positive: one service to deploy, observe and back up; transactions
  across message + queue rows are trivially atomic; refactoring across
  modules is cheap while the team is small; testing can run the whole
  service in one process.
- Negative: the relay is a single failure domain — a relay outage stops
  delivery until it restarts. Mitigated (not eliminated) by the
  sender-side outbox spool and by backups; accepted for MVP.
- Negative: a bug in one module can take down the whole service.
  Mitigated by module boundaries, tests, and the health endpoint.
- A module may be extracted into a separate service later only if a
  proven need arises, and only via a new ADR.

## Alternatives considered

- **Microservices** — rejected for MVP: operational overhead (service
  discovery, distributed transactions, N deployments) with no proven
  scaling need; the approval record explicitly excludes it.
- **Single unstructured service (no modules)** — rejected: queue/lease/
  dedup logic is the hardest part of the system; without boundaries it
  becomes untestable.
- **Serverless / Workers + Durable Objects** — considered in the design
  report (TypeScript + Cloudflare Workers, $5/month, lightest ops);
  rejected for the approved stack because it would require rewriting
  the already-verified PoC queue semantics into a different runtime
  and gives up ordinary PostgreSQL transactions. May be revisited
  post-MVP by ADR if hosting needs change.
