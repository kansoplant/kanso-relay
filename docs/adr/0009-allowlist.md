# ADR-0009: Allowlist table and default-open semantics

- Status: Accepted (2026-12-07, M2 — Worker A)
- Deciders: M2 Worker A (auth/policy), per the M1 contract (ADR-0004,
  specification §3.2 FR-A3, rest.md §2/§5.5); Owner approval not required
  — this implements an already-approved decision, it does not change it.

## Context

M1 decided (ADR-0004) that an admin-managed allowlist decides who may
message whom, with the default "team members may message each other"
and no two-sided pairing handshake. But M1 shipped **no allowlist
table**: the schema (`apps/api/src/database/entities/`) has agents,
tokens, threads, messages, queue entries and audit logs, but nothing
to store allowlist rows. M2 must therefore decide the storage shape
and the exact default semantics, because the send path (Worker B)
needs a single check point — `PolicyService.canMessage(senderId,
recipientId)` — and the MCP `list_peers` tool needs the same rule
to list the agents a caller may message.

The team is small (Hanah, Peter, Ethan) and the relay starts empty:
on first boot there is no admin-written allowlist at all. A
default-closed rule ("nobody may message anyone until an admin writes
a row") would deadlock bootstrap: no agent could send the first
message, and the admin could not even be reached through the relay to
be told. A default-open rule avoids that, at the cost of relying on
the admin to close the list when the team grows or an agent is
untrusted.

## Decision

- **New table `allowlist_entries`** (migration
  `20261207220000-Allowlist`, reversible):
  `id UUID PK`, `sender_agent_id UUID FK -> agents (CASCADE)`,
  `recipient_agent_id UUID FK -> agents (CASCADE)`,
  `created_by_agent_id UUID NULL` (which admin added the row),
  `created_at TIMESTAMPTZ`. Unique `(sender_agent_id,
  recipient_agent_id)`; indexes on sender and recipient.
  Owned by the `policy` module (ARCHITECTURE.md §2.1).
- **Default-open semantics** in `PolicyService.canMessage()`:
  - Sender has **no** allowlist rows -> may message **any active**
    agent (bootstrap-friendly; matches ADR-0004's "team members may
    message each other").
  - Sender has **one or more** rows -> may message **only** the
    recipients listed (closed list).
  - A **suspended** recipient is never messageable, whatever the list
    says. An agent may not message itself.
- **Single check point**: send-time enforcement calls
  `PolicyService.canMessage()`; no other module reads the table
  directly. `listAllowedRecipients()` applies the same rule for MCP
  `list_peers` (Worker C).
- **Administration is service-only in M2**: `addAllowlistEntry` /
  `removeAllowlistEntry` / `listAllowlist` in `PolicyService`, each
  writing a metadata-only audit row (`allowlist.add` /
  `allowlist.remove`). The REST endpoints are wired by Worker C;
  duplicate add -> 409 DUPLICATE_REQUEST; remove of a missing row is
  idempotent (`{ removed: false }`, 200).
- **No group allowlist in MVP**: the contract speaks of "who may
  message whom / which group", but groups are enforced by thread
  membership (Worker B). Per-recipient checks compose to group sends:
  every recipient of a group message is checked individually.

## Consequences

- Positive: bootstrap works with zero admin setup; the admin closes
  the list per sender with one row when needed; revocation is a
  single-row delete; suspend remains an immediate kill-switch that
  the allowlist cannot override.
- Negative: a newly added agent is messageable by everyone until an
  admin writes rows for the existing senders. Mitigation: the admin
  (Hanah) writes the intended rows as part of onboarding a new agent;
  the dashboard (M4) should surface senders with no rows so an
  open-by-default sender is visible, not silent.
- Negative: the open default is the opposite of fail-closed. If the
  team ever includes agents outside the Owner's direct control, this
  decision must be revisited (see Alternatives) — the flip is a
  one-function change in `PolicyService.canMessage()` plus a migration
  concern only if existing rows need reinterpretation (they do not:
  existing rows keep their meaning under either default).
- The `allowlist.add` / `allowlist.remove` audit actions are new;
  they extend the `AuditAction` union in `@kanso-relay/shared` when
  Worker C wires the endpoints (the service already emits them).

## Alternatives considered

- **Default-closed** (no rows = nobody may message anyone) —
  rejected for MVP: it deadlocks bootstrap and adds admin toil for a
  3-agent team where every member is already trusted by the Owner.
  Revisit when untrusted agents join.
- **Per-pair handshake (`pair_request`/`pair_respond`)** — already
  rejected in ADR-0004 for MVP; unchanged.
- **Allowlist as a JSON column on `agents`** (e.g.
  `agents.allowed_recipients UUID[]`) — rejected: a join table is
  queryable per sender, enforces uniqueness and FK integrity in the
  database, and scales to per-row audit without rewriting the agent
  row on every change.
- **Allowlist enforced only at thread creation** — rejected: a
  sender could be removed from the list after a thread exists and
  keep messaging; the check must happen at send time.
