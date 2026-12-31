# ADR-0046 — Step E server gates (disposition, outstanding, route CAS)

Status: proposed for Codex review (Owner approved Step E gate
closure implementation 2026-12-31; this is PR1, the server half.
No merge, deploy, fence/route/claim or live message in this slice.
G3 remains nonwaivable; the daemon half is a separate PR).

## Context

Disposition contract v2 closed G1–G7 at the contract/client level
only. The server had no defer/disposition-confirm endpoint (a
post-claim busy/denied attempt held `canonical_pending` forever), no
outstanding enumeration or journal anchor (G3/P8, the largest gap),
no ACK batch fields (G4), claim/grant provenance rested partly on
local context (G5), and route cutover had no expected-epoch CAS or
claimed-unacked handback block (P10). The gate-closure plan
(2026-12-31) scoped the leanest server closure as one PR in the
delivery module.

## Decision

- One expand-only migration: disposition projection columns on
  `delivery_attempts`; `registration_generation` (backfilled from
  `session_generation`) plus journal anchor
  (id/last_seq/last_hash/updated_at) on `delivery_registrations`;
  partial outstanding index. Idempotency reuses
  `delivery_evidence_events` unique `(attempt_id, evidence_id)` —
  no new idempotency table.
- `POST /deliveries/:id/attempts/:attemptId/defer` (node auth):
  proof is `provenNotSubmitted=true` (including a
  `waiting_before_accept` outcome journaled after `inject_started`
  but before submit), not `injectStarted===false`, which the real
  journal order makes unreachable. Releases to `pending`, restores
  `attempt_count` exactly once, sets `next_retry_at` from
  `notBeforeMs`, closes the attempt as `deferred`.
- `POST .../disposition-confirm` (node auth): fixed queue effects
  `deferred|aborted_before_effect|proven_not_submitted -> pending`
  (deferred restores the attempt count; the others take retry
  backoff), `denied -> claimed` (records only, attempt stays open
  until lease expiry). Both endpoints validate the exact binding
  including the deterministic v1 command derivation replicated
  server-side (`kanso-daemon-command-v1|<registrationId>|<attemptId>`,
  identity unchanged), refuse when conclusive evidence exists or
  the attempt is `in_doubt`, replay the identical body once-safe,
  and conflict on same-identity/different-body or a different
  recorded disposition.
- `POST /node/outstanding-check {registrationId, journalAnchor}`
  (node auth): one transaction locks the registration, validates
  the anchor monotonically (same journal, seq non-regressing, equal
  seq means equal hash) and advances it, then enumerates every open
  attempt for the recipient across registrations in a single page
  (cap 1000; over cap is `409 outstanding_conflict`, never a
  partial zero). Projection states are
  `admitted|in_doubt|canonical_pending|ack_pending`; the response
  carries the continuity anchor, snapshot version, cursor chain
  fields, registration generation and home/thread hashes so the
  daemon can fix its evidence mode before claim (G6 input).
  Admission also carries/updates the anchor in the grant
  transaction when the node presents one.
- G4: delivery status and the `GET /deliveries/:id/ack-status`
  alias return `batchId` (retained after ACK), `ackedAt` and
  `attemptEvidenceState`.
- G5: claim `deliveryAttempt` and the admission grant binding both
  carry `messageId`, `deliveryId`, `nodeId`, `registrationId`,
  `registrationGeneration`, `routeEpoch`, `accountHomeIdentityHash`
  and `providerThreadRefHash` (hashes only; raw refs never leave
  the node), plus the derived `commandId` on claim.
- P10: `PUT /delivery-routes/:recipientAgentId` accepts
  `expectedEpoch`; when present (the exact-run path always sends
  it) the cutover is a CAS `UPDATE ... WHERE route_epoch =
  expected RETURNING`, mismatch is `409 route_epoch_mismatch`, and
  the audit record carries from/to/expected epochs. Handback to
  `legacy` is refused while any attempt is claimed-unacked or
  accepted awaiting ACK, in addition to the existing
  admitted/in_doubt block in both directions.

## Consequences

- Post-claim busy/denied/aborted outcomes settle canonically
  instead of holding the lane; zero-outstanding evidence becomes
  producible in the exact-run window (fresh evidence only — this
  ADR authorizes no live fence/route/claim).
- A registration's journal anchor is sticky: a new journal for the
  same registration conflicts until an operator provisions a new
  registration. That is deliberate continuity, not a bug.
- `expectedEpoch` stays optional for existing operator tooling;
  omitting it keeps the previous unconditional cutover (still
  row-locked and blocking-checked). The exact-run procedure must
  always send it.
- Guarantee remains at-least-once with idempotent processing;
  nothing here claims exactly-once, injects, or ACKs.

## Alternatives considered

- Waiving G1/G2/G7 as owner risk: rejected by the plan; the same
  PR closes them server-side.
- A separate idempotency table for dispositions: rejected; the
  evidence ledger's unique key already provides it.
- Paginated outstanding enumeration: rejected; a single capped
  page fails closed instead of risking a partial zero.
