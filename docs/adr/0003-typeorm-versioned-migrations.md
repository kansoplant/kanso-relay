# ADR-0003: TypeORM with versioned migrations

- Status: Accepted (2026-12-07, M1)
- Deciders: Hanah (PM), within the approved stack

## Context

The approval record requires PostgreSQL with "migration có version,
transaction và constraint phù hợp" (versioned migrations, transactions
and appropriate constraints). The schema must evolve across M2–M5
without losing pending messages, and a failed deploy must be
reversible. TypeORM 0.3.x is the approved ORM.

## Decision

- Use TypeORM 0.3.x with **versioned, timestamped migration files**
  under `apps/api/src/migrations/`, applied in order by the TypeORM
  CLI / NestJS bootstrap. Each migration is reversible (`up`/`down`).
- Schema changes go through a migration only. `synchronize: true` is
  forbidden in every environment except throwaway local scratch work,
  and must never be enabled against shared or production data.
- Enforce invariants in the database, not only in application code:
  `UNIQUE` on `tokens.token_hash`, `messages.idempotency_key`,
  `processed_events.event_id`, `agents.handle`, and the
  `thread_members` composite key; foreign keys on all relations;
  `CHECK` constraints on status enums where practical.
- Multi-row writes for one send (message + N queue entries) run in a
  single transaction.

## Consequences

- Positive: schema history is reviewable in Git; deploys are
  repeatable; rollbacks are possible; dedup is enforced even if
  application code has a bug.
- Negative: migrations add ceremony to every schema change; a bad
  migration can block deploys. Mitigated by reviewing migrations like
  code and testing them against a scratch database in CI.
- Negative: TypeORM's migration generator must be checked by hand;
  generated output is not trusted blindly.

## Alternatives considered

- **`synchronize: true`** — rejected: it can drop/alter tables
  unpredictably and is unsafe with real messages.
- **Raw SQL migrations without an ORM** — viable, but TypeORM is the
  approved ORM and its entity model is used by the queue/messaging
  services; splitting the two would add a second source of truth.
- **Prisma** — not considered further; the approved stack names
  TypeORM, and switching ORM is a stack change needing Owner approval.
