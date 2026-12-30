# ADR-0044 — Recipient mailbox fence (all-sender empty proof + enqueue gate)

Status: proposed for Codex review (one-message plan v3 P2 blocker;
Owner approved the leanest server-side fence/counts 2026-12-30.
No merge, deploy, exact-run or live message in this slice).

## Context

The daemon one-real-message trial must prove the recipient mailbox
empty and keep it empty until the one allowed send lands, so the
FIFO claim cannot take a foreign or old message. The shadow summary
(ADR-0041) counts only an explicit sender allowlist, so it cannot
prove emptiness across all senders; and even an all-sender count
alone leaves a TOCTOU window — a producer can enqueue between the
check and the claim. Widening reads (admin queue view, cross-agent
counts) was rejected: the proof must stay recipient-scoped.

## Decision

- New table `mailbox_fences`, one row per `(tenant_id,
  recipient_agent_id)` (unique), reused across epochs: `epoch`
  (bigint, increments per acquire), `state`
  (`open`/`sealed`/`released`), `allowed_sender_agent_id`,
  `allowed_idempotency_key`, `consumed_message_id` (nullable),
  `expires_at`, timestamps. FK `(recipient_agent_id, tenant_id)`
  → `agents(id, tenant_id)` ON DELETE CASCADE. Expand-only
  migration; no row means unfenced, behaviour unchanged.
- Three token endpoints on the caller's own mailbox only
  (recipient/tenant from the token; extra query/body fields
  rejected; `Cache-Control: no-store`; classified `token` in the
  ADR-0028 endpoint matrix):
  - `POST /queue/mailbox-fence {allowedSenderAgentId,
    allowedIdempotencyKey (1–128), ttlSeconds (60–3600)}` —
    acquires only when pending + claimed across **all** senders is
    zero, else `409 mailbox_not_empty` with counts; an active
    fence gives `409 mailbox_fence_active`. Dead-letter counts are
    reported but do not block (never claimed).
  - `GET /queue/mailbox-fence` — passive one-statement snapshot:
    fence view (or null, with `expired` flag) + all-sender counts
    + `snapshotAt`. No requeue or other mutation.
  - `DELETE /queue/mailbox-fence {epoch}` — releases only the
    exact epoch; mismatch/released/absent gives
    `409 mailbox_fence_epoch_mismatch`.
- Serialization: acquire/release and every enqueue touching a
  recipient take the same per-recipient advisory transaction lock
  (`pg_advisory_xact_lock(hashtextextended('mailbox-fence:' ||
  recipient, 0))`) inside their transaction. An enqueue therefore
  either commits before an acquire counts (and is counted) or runs
  after the fence exists (and is gated). Claim/ack/requeue take no
  lock but cannot create entries, so an empty fenced mailbox stays
  empty except for the allowed send.
- Enqueue gate in the send transaction (`sendAsPrincipal`, before
  any write; idempotent replay still returns the existing message
  before the gate, and a concurrent same-key replay that reaches
  the gate after the winner sealed resolves to that winner instead
  of `mailbox_fenced`): recipients locked in sorted order. No or
  released fence → proceed. Unreleased fence → only the
  exact allowed `(senderAgentId, idempotencyKey)` send proceeds,
  and only before expiry,
  sealing the fence with its preallocated message id in the same
  transaction; every other sender, including a human principal,
  gets `409 mailbox_fenced`. A group send touching one fenced
  recipient rolls back whole — no partial delivery. The fence
  keeps rejecting until explicit epoch release — expiry is only
  the deadline for the allowed send, never an automatic release
  (fail closed) — so a second send cannot slip in behind the
  first and protection cannot lapse while an outcome is open.
  The same gate covers the other enqueue path, decision-response
  fanout (its random idempotency key is never the allowed one, so
  resolve rolls back and retries after release), and
  operator redeliver of a dead-letter entry is rejected under an
  unreleased fence, expired or not — dead-letter did not block acquire, so
  resurrecting it would break the proof.
- Errors use the standard Relay error shape with stable codes
  (`mailbox_not_empty`, `mailbox_fence_active`, `mailbox_fenced`,
  `mailbox_fence_epoch_mismatch`), all HTTP 409. Counts/epoch/state
  ride in `details`; no message content or other recipient's data
  is exposed.
- Delivery remains at-least-once with idempotent processing; the
  fence proves mailbox emptiness/exclusivity for one send, it is
  not an exactly-once claim.

## Consequences

- The trial can now: acquire (proving all-sender empty), send the
  one allowed message, observe `sealed` + `consumedMessageId` and
  counts `pending: 1, claimed: 0`, then claim — with no window for
  a foreign enqueue. Only explicit release by epoch restores
  normal delivery; a forgotten fence blocks that one recipient
  until released (deliberate fail-closed handback, R2).
- Senders to a fenced recipient see a definite `409
  mailbox_fenced` and must retry after release; group sends
  including that recipient fail whole rather than delivering
  partially. This is deliberate: expiry never reopens the mailbox
  on its own.
- Every send now takes one advisory lock + one indexed fence
  lookup per recipient inside its transaction, even when unfenced.
  That is the price of closing the TOCTOU without a global lock;
  locks are per-recipient and held only for the send transaction.
- A fence row persists after release/expiry (epoch history for
  stale-release detection); one small row per recipient that ever
  fenced.

## Alternatives considered

- All-sender counts only (widen shadow summary): proves emptiness
  at an instant but leaves the check→claim TOCTOU open. Rejected.
- Admin/cross-agent queue read for the operator: widens read
  authority and still has the same TOCTOU. Rejected.
- Pausing all producers / maintenance mode for the trial: global
  blast radius for a one-recipient proof. Rejected.
- Claim-side filtering by sender/message pin only (ADR-0043):
  already present, but FIFO claim still consumes whatever is
  first; it detects a foreign message after claiming it instead of
  preventing the enqueue. Kept as defence in depth, not a
  substitute.
