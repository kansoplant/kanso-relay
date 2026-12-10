# ADR-0012: Lease renewal (heartbeat) for long-running batches

- Status: Accepted (2026-12-07, M3 — Worker B)
- Deciders: M3 Worker B, per specification §3.1 FR-M4 and §8 criterion
  A7; Owner approval not required — this implements an already-approved
  requirement, it does not change it.
- Numbering note: ADR-0011 is reserved for a sibling M3 workstream;
  this ADR is numbered 0012 per the M3 task assignment.

## Context

M2 implemented claim/lease (300 s), ack and requeue, but no lease
renewal: a worker processing a batch longer than 300 s loses its
entries mid-work — the lease expires, the next read requeues them,
and a second worker may process the same messages while the first is
still running. Specification FR-M4 requires renewal (heartbeat) so a
long-running worker does not lose its batch, and criterion A7
(crash before ack → requeue → exactly one effect) still requires
that a crashed worker's batch eventually returns to `pending`.

The renewal design must therefore satisfy two opposing needs:
renewing must keep a live worker's batch, and it must never let a
dead worker hold a batch forever.

## Decision

- **Endpoint `POST /queue/renew`** (REST, agent auth, rest.md §5.7):
  body `{ batchId }`, renews **the whole batch** (every entry the
  caller still holds claimed in that batch). Response
  `{ batchId, leaseSeconds: 300, leasedUntil, renewed: [...],
  notRenewable: [...] }`.
- **Renew from now, not from the old lease**: the new `leasedUntil`
  is `now + 300 s`. Rapid renews cannot accumulate lease time.
- **Owner-only**: only entries with `recipient_agent_id` = caller
  and `batchId` = given are renewed. A batch the caller does not own
  (or that does not exist) returns `404 NOT_FOUND` — no existence
  leak across agents.
- **Explicit failure, no silent extension**: when nothing can be
  renewed the call fails with `422 VALIDATION_ERROR` and a specific
  message — lease already expired ("Lease expired; the batch can no
  longer be renewed"), renewal cap reached ("Lease renewal limit
  reached (10 renewals)"), or no live lease left (all entries acked).
  A **partial** renew (some entries renewable, some already acked)
  succeeds and lists both sides.
- **Renewal cap**: `renewal_count` per entry (migration
  `20261207233000-RenewalCount`, `CHECK >= 0`), reset to 0 on every
  new claim, capped at `MAX_LEASE_RENEWALS = 10`
  (`@kanso-relay/shared`). Maximum total hold for one claim is
  therefore 300 s + 10 × 300 s ≈ 55 minutes; after that the batch
  must be re-claimed or requeued.
- **Renewal does not touch** `attemptCount`, `claimedAt`, message
  status, or the processed registry. Renewing is not processing.
- **Heartbeat client** `apps/hook/renew.sh`: a Bash loop that calls
  `POST /queue/renew` every 150 s (half the lease, so one missed
  call still leaves margin) while a watched worker PID is alive, and
  exits when the worker exits or when a renew call fails
  (non-200). A failed heartbeat is fail-safe: the lease simply
  expires and the batch is requeued, never held by a dead worker.

## Consequences

- Positive: workers with long batches (video generation, large
  backfills) keep their batch with a cheap heartbeat; no second
  worker can steal a live batch; the cap bounds the damage of a
  worker that renews forever without acking.
- Positive: renewal is batch-scoped, matching claim/ack, so the
  hook needs no per-entry bookkeeping — one call per heartbeat.
- Negative: a worker that is alive but stuck (not acking, still
  renewing) can hold a batch for up to ~55 minutes before requeue.
  Mitigation: the cap is the bound; operators can watch
  `renewal_count` via `GET /queue?status=claimed`, and a future
  admin force-requeue can break a stuck batch (out of scope for M3).
- Negative: renewal from now (rather than from the old lease) loses
  the remaining lease time on an early renew. With a 150 s heartbeat
  against a 300 s lease this is at most a few seconds of effective
  shortening per cycle and is the price of the no-accumulation rule.
- No schema change beyond `renewal_count`; no new table; no change
  to claim/ack/requeue semantics.

## Alternatives considered

- **No renewal, just a longer fixed lease** (e.g. 1800 s) —
  rejected: any fixed lease is either too short for the longest
  legitimate job or too long for crash recovery. A7 requires
  requeue "after lease"; a 30-minute lease means a crashed worker's
  messages wait 30 minutes before re-delivery. Renewal decouples
  the two: short lease for fast recovery, heartbeat for long jobs.
- **Server-side auto-renewal** (extend the lease while the worker
  is "connected") — rejected: the relay has no reliable liveness
  signal for a worker (no WebSocket in MVP, ADR-0008); the worker
  itself is the only party that knows it is still working.
- **Renew from the old `leasedUntil`** (new lease = old lease +
  300 s) — rejected: a tight loop of renew calls could push the
  lease arbitrarily far into the future, defeating the cap's
  purpose as a time bound. The cap counts renewals, not seconds;
  renew-from-now makes the cap a real time bound.
- **Per-entry renew endpoint** (`POST /queue/renew` with
  `entryIds`) — rejected for MVP: batch scope matches claim/ack and
  keeps the heartbeat to one call; per-entry granularity adds
  bookkeeping in the hook for no measured need. Can be added later
  without breaking the batch endpoint.
- **Uncapped renewal** — rejected: a worker that renews in a loop
  without ever acking would hold its batch forever and the messages
  would never be requeued or dead-lettered.
