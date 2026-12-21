# ADR-0026 — Pending age prompts attention, never session retirement

## Context

A live, quota-available Coordinator may be busy reviewing code or idle while
waiting for Hanah, a child or an external service. A Relay entry remaining
pending for five minutes does not distinguish that normal wait from a stuck
consumer. Automatically fencing on that timer caused a healthy session to
retire and could strand pending work during Pool reconciliation.

## Decision

Treat pending/wake/held-delivery age as an advisory attention signal, not a
reason to fence/retire a Coordinator, release its lease or open a replacement.
Continue metadata polling and cooldown-bounded reminders to the same healthy
session. Never resend mail already stored as held; recheck it and report age
attention once. Keep quota/auth/blocked-action, verified exit, exact identity,
Pool ownership and the ADR-0025 checkpoint/epoch/quiescent handoff checks.
Unknown evidence remains fail-closed; time alone cannot replace it.

Provide `relay-agent.mjs --check` as a guarded, read-only queue check for the
active agent. It validates a complete snapshot and sender allowlist and
returns only count and pending IDs; it performs no claim/ACK. Retain the same
mailbox serialization and generation guard as receive, rejecting old/fenced/
bootstrap terminals before networking. Do not create a second reader daemon,
change the existing receive/ACK lifecycle or move processing policy into Relay.

Agent instructions require bounded external waits and proactive checks at safe
boundaries, with a suggested 60-second wait interval, after long commands and
before turn completion. Pending work is handled idempotently through the
authorized inbound workflow without overlapping readers. These are cooperative
agent checks, not a promise to interrupt an in-flight command or force a model
turn while unavailable. Deployment, state repair and automation enablement stay
separately authorized.

## Consequences

- Long work and external waits preserve their Coordinator and lease; reminder
  receipts still do not prove message processing or task completion.
- A truly hung session that continues reporting healthy cannot be diagnosed by
  queue age alone. Attention requires evidence or operator reconciliation; the
  watcher does not silently promote an unproven replacement.
- Existing installed helpers and Coordinator waiting instructions must be
  updated together; source changes alone do not repair a fenced generation.
- Relay delivery remains at-least-once with idempotent agent processing. No
  task-management or recovery decisions are added to Relay transport.

## Alternatives considered

- Rotating after five idle minutes still mistakes external waits for failure.
- Longer fixed deadlines postpone the same ambiguity.
- Raw API checks or an independent claim loop would bypass allowlists/fencing
  or introduce concurrent readers, so use the guarded helper instead.
