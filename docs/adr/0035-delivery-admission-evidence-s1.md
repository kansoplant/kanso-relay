# ADR-0035 — S1 server admission / delivery evidence

- Status: Proposed (2026-12-29, Local Node Daemon S1 slice; merging
  this change is the acceptance record). Source spec:
  local-node-daemon S1 admission/evidence spec 2026-12-29, from
  plan v0.3 §10–11 (F1–F7) and the B+C reuse gate. This change is
  server-only: no daemon/sidecar, no inject path, no Coordinator
  move, no recipient cut over by default, no merge/deploy implied.

## Context

The native B→Codex qualification proved one nonce roundtrip in a
narrow scope; it did not prove admission, evidence, settlement or
crash safety. Before any active route may inject under the new
contract, the server needs one enforcement point that answers, per
recipient and per attempt: who is the single delivery owner, was
the inject admitted before the side effect, is there an exact
receipt, or is the outcome `in_doubt` — and when retry is safe
without opening duplicate delivery.

## Decision

1. **Mapping onto the existing schema.** A delivery is a
   `queue_entries` row (one message to one canonical recipient,
   `agents.id`); the claim batch id is the lease id. Five new
   tables (`delivery_nodes`, `delivery_registrations`,
   `delivery_route_ownership`, `delivery_attempts`,
   `delivery_evidence_events`) carry node credentials (hash only),
   registrations, route ownership, attempts and the append-only
   evidence ledger. Migration is expand-only; legacy deliveries
   project `unknown_legacy` and every recipient stays `legacy`
   until an operator cutover (no route row = legacy, epoch 0).
2. **Admission CAS before inject.** Claim under an
   `admission_required` route creates a `not_admitted` attempt in
   the claim transaction (capability version, route epoch, session
   generation, server-expected payload digest bound to the stored
   message version). Admission is one transaction — queue row lock,
   attempt row lock, full binding re-check, conditional UPDATE on
   state+version — backed by partial unique indexes (one open
   admitted/in_doubt attempt per delivery, unique command/admission
   ids). Retry with the same `command_id` returns the canonical
   grant; a different command after grant conflicts. The owner
   binding written at grant is never retargeted. The historical
   grant is separate from live inject permission: every grant
   response carries `injectPermission` re-evaluated at response
   time (attempt state, claim lease, node/registration status,
   route epoch, session generation, message/disposition), bounded
   by `validUntil` = lease expiry. Replay POST after permission
   is lost (lease expiry, revoke, epoch/generation move, hold,
   settled attempt) fails closed with the denial code and the
   historical grant in error details; lookup GET returns the
   historical grant with `injectPermission.allowed=false`. Neither
   may be used to inject — only `allowed=true` authorises the
   side effect, and only inside its bound.
3. **`in_doubt` is a replay hold.** Lease expiry, revoke or
   supersede after grant moves the attempt to `in_doubt`; requeue,
   claim, fallback and redeliver are blocked for that delivery.
   Exits are only: exact receipt, proof of no submit
   (`sideEffect=none`), or operator disposition (dead-letter
   `in_doubt_unresolved`, or manual redeliver with explicit
   duplicate-risk acknowledgement). Closed holds stay in history
   and never block a later attempt.
4. **Exact receipt binding, idempotent evidence.** Receipts must
   match recipient/delivery/attempt/admission/command/registration/
   generation/epoch/provider session+thread/account-home (stored
   and compared as hashes) and payload digest. Weak milestones
   (wake, claim, journal, socket write) never become
   `accepted_to_session`; ACK stays a separate axis and is allowed
   after an accepted receipt even past lease expiry so settlement
   cannot wedge. Evidence is idempotent on
   `(attempt_id, evidence_id)` + canonical payload hash; conflicts
   and contradictory conclusions never overwrite. Tenant and actor
   ownership are checked before any replay success/conflict is
   returned: only the owning node or an authorised same-tenant
   operator may replay recorded evidence, so an unrelated node
   cannot probe a recorded `evidence_id` (S-A1).
5. **Separate credential classes.** Node tokens (`kn_…`, hash only)
   authenticate only admission/evidence for their own
   registrations; they cannot ACK, reconcile or redeliver. Agent
   tokens cannot admit. Provisioning, cutover, revoke, reconcile
   and redeliver are admin-scope and audited metadata-only. Late
   exact evidence for a historical attempt whose original node
   has been revoked is appended by an authorised operator via
   `POST /deliveries/:deliveryId/attempts/:attemptId/reconcile-evidence`
   (admin scope, audited, same exact-binding and idempotency rules
   as node evidence, event actor `operator`). The revoked node
   credential stays denied on every path, and operator reconcile
   grants nothing new: no admission, no revived node/registration,
   no epoch move, no inject right — it only appends a fact to the
   old attempt so `in_doubt` can exit on proof instead of operator
   disposition alone.
   Cutover (either direction) increments `route_epoch` and is
   refused while an admitted/in_doubt attempt is unresolved;
   registration replacement increments `session_generation`.
6. **Retention fails closed.** Attempt/event FKs are RESTRICT;
   retention and admin purge skip/refuse messages with attempts
   until an evidence-retention policy is decided. Migration `down`
   refuses once S1 data exists — rollback keeps the tables as the
   replay guard (spec §11), it does not drop them.

## Consequences

- Legacy behaviour is unchanged until a recipient is cut over;
  after cutover the legacy claim path for that recipient is refused
  (`admission_conflict`) so two routes never claim/inject the same
  canonical recipient.
- Redeliver reuses the queue entry (unique message+recipient) and
  the next claim creates a new attempt linked to the same delivery;
  attempt history is preserved. This is the one deliberate mapping
  deviation from the spec's "new delivery" wording.
- Deferred to later slices: MCP read tools
  (`get_delivery_status`/`list_delivery_holds`), Monitor UI,
  provider-exact receipt definitions, evidence retention numbers,
  hold-age alert thresholds, and any active inject route (S3/S4
  gates). REST read model (`GET /deliveries/:id`,
  `GET /delivery-holds`) is the S1 surface for those.

## Alternatives considered

- **Journal/wake as delivery proof** — rejected: local milestones
  cannot prove session acceptance and reopen duplicate delivery
  after a crash (F1).
- **Backfilling legacy deliveries as delivered** — rejected:
  missing evidence must stay `unknown_legacy` (spec §3.2).
- **Reusing agent tokens for nodes** — rejected: a node must never
  gain ACK/consume rights (spec §5.3, §12).
