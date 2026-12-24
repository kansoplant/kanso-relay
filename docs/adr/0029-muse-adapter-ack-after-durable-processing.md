# ADR-0029 — Muse adapter: ACK after durable processing

- Status: Accepted (Owner decision 2026-12-23); implementation in
  PR #80, not merged/deployed/enabled by this ADR.
- Scope: per-agent Muse adapter template `apps/muse-adapter/`
  only. Relay server semantics are unchanged: at-least-once
  delivery, idempotent processing, never exactly-once.

## Context

The first Muse hook/wake v2 design claimed, journaled and ACKed
immediately, then processed. That stops the 300-second lease
burning while a worker starts slowly, but it breaks the
process-then-ACK contract (FR-M5, ARCHITECTURE.md §6.2): if the
worker, disk or machine dies after the ACK and before the effect,
Relay will not redeliver and a local journal alone cannot
guarantee recovery. Codex review of the plan and of PR #80
required either process-then-ACK with lease renewal, or a
separate approved early-ACK architecture with a durable
queue-of-record. The Owner chose process-then-ACK.

Two further review findings shape this ADR: Relay MCP requires
`idempotencyKey` to be a UUID, and confirmation-looking text
must never silently swallow real work ("OK, please deploy the
fix"). The journal also held full message content indefinitely.

## Decision

1. **Detect-only hook.** The hook polls pending, coalesces bursts
   and wakes the worker; it never claims, so no lease burns
   while the worker starts. Busy deferral requires a live PID
   and a fresh heartbeat; a dead PID / stale heartbeat clears
   the marker, rechecks the queue and recovery-wakes.
2. **Claim -> journal -> process -> ACK.** The worker claims,
   fsyncs a journal event per message, processes with automatic
   lease renewal (bounded, fail-safe stop on stale progress,
   renew failure or budget end; the renewer never ACKs), then
   fsyncs a `completed` event and only then ACKs that entry.
3. **Immediate ACK is the narrow exception.** Only (a) strict
   confirmation / no-effect messages and (b) duplicates already
   completed in the journal are ACKed at claim time.
4. **Strict confirmation.** Silent/no-effect requires the whole
   message to be one bare confirmation phrase (text parts only,
   no attachments) AND either trusted `kanso.routing`
   confirmation metadata (strict shape, known origin, trusted
   sender) or a sender explicitly listed in the local registry
   `trusted_confirmation_senders` (empty by default). Any extra
   work text makes it ordinary work: delivered, never silenced,
   never ACKed as no-effect.
5. **UUID effect keys.** The per-message downstream idempotency
   key is a deterministic UUIDv5 of the message id, reused on
   crash replay and on the legacy-marker fallback, satisfying
   the Relay MCP UUID requirement. `send_routed.py` rejects a
   non-UUID key before sending.
6. **Bounded journal retention.** Full content is kept only for
   incomplete messages. Compaction (threshold-triggered at
   claim, or the `compact` command) rewrites the journal
   atomically: incomplete entries keep their full claimed
   event; completed entries become content-free tombstones kept
   at most 30 days and at most the newest 1000 by default
   (configurable, bounded). The dedupe window is therefore
   explicit and finite; torn lines are dropped because they
   were never durable and never ACKed.
7. **Routing hints stay untrusted.** `kanso.routing` and the
   legacy marker are honoured only with strict shape, a known
   origin chat and a trusted sender; otherwise ignored entirely
   with a bounded warning. They never grant access.
8. **CI evidence on Ubuntu.** The adapter is POSIX (flock,
   bash, python3) and runs on Linux Muse hosts; its tests run
   in the Ubuntu CI job via `pnpm test:muse-adapter`. The
   Windows job remains scoped to the trial deploy CLI; running
   the adapter on Windows means WSL/Linux, not native Windows.

## Consequences

- A crash before journal redelivers with no effect yet; after
  journal it resumes; after effect before complete it replays
  into the same UUID effect key (at most one re-attempt per
  crash window); after complete before ACK the redelivery ACKs
  the completed duplicate with no re-effect.
- ACK visibility is later than early-ACK by design; user-facing
  results are reported when processing finishes, not gated on
  the ACK round-trip.
- Confirmation senders must be opted in per agent registry;
  unconfigured agents treat every confirmation as work, which
  is noisy but never lossy.
- After the retention window a completed tombstone is gone, so
  an extremely late redelivery would be processed again; the
  UUID effect key still dedupes downstream sends.
- Enabling the adapter per agent remains a separate Owner
  decision after merge/deploy, one agent at a time, with the
  bounded ping plan in `apps/muse-adapter/ping_plan.py`.

## Alternatives considered

- **Early ACK with durable local queue-of-record:** rejected for
  now; it needs crash/machine-loss recovery, retention and
  ownership guarantees beyond a local journal, i.e. its own ADR
  and approval before any agent relies on it.
- **Text-prefix confirmation classifier:** rejected; it
  silences work that merely starts with a confirmation word.
- **Unbounded journal:** rejected; content retention and
  whole-file reads must stay bounded before wide enablement.
