# Local Node Daemon — disposition contract v2 (G1–G7 closure)

Status: **daemon implementation wired (Step E gate closure PR2,
2026-12-31, base `57a3c00`) against the PR1 server contract in the
gate-closure plan.** The pre-claim gate
(`src/composition/preclaim-gate.mjs`) runs at the end of readiness
before every claim: fence verify (gatekeeper windows), G3
outstanding-check, G5 provenance, G6 evidence mode,
dispositionGate with owner-risk gaps defaulting empty and named
per gap. The gate stays shut for a real message until the server
side is merged, deployed to trial, and evidenced fresh inside the
exact-run window. No exact-run, no real message, and no route
change is authorized by this document.

Client rules live in `src/composition/disposition-v2.mjs`; wiring
in `preclaim-gate.mjs`, `s1-adapters.mjs` (defer/confirm
branches), `wiring.mjs` (ack lookup, receipt anchor persist),
`receipt-anchor.mjs` / `receipt-recovery.mjs` (G7). V1 invariants
§1 and order of operations §3 remain normative; v2 only adds the
missing disposition paths. Guarantee remains at-least-once with
idempotent processing; nothing here claims exactly-once.

Client validation is schema-first and fail-closed: plain objects
only, exact full binding (`deliveryId`, `attemptId`, `commandId`,
`registrationId`, `claimLeaseId`) echoed on every server result,
enum membership by own key only, ISO-8601 timestamps, and digest
shape wherever a hash is claimed. Malformed input returns a hold;
it never throws and never passes by filtering or coercion.

## G1 — Post-claim defer/release

- Endpoint: `POST /deliveries/:deliveryId/attempts/:attemptId/defer`
  (node auth), body `{commandId, registrationId, claimLeaseId,
  reason: busy|quota|not_ready, notBeforeMs}`, idempotency key
  `<commandId>:defer`. Replay with the same key+body returns the
  original result with `idempotentReplay:true`; same key, different
  body is a conflict hold, never a second release.
- Server CAS predicate (all must hold atomically): attempt belongs
  to the caller's registration, entry `claimed` under
  `claimLeaseId`, attempt not admitted-or-admitted-without-inject
  proof state, no evidence recorded, lease live. The transition
  releases the entry to `pending`, restores `attempt_count` by one
  (the claim increment is undone exactly once, guarded by the
  idempotency record), sets `next_retry_at` from `notBeforeMs`, and
  closes the attempt as `deferred`.
- Client rule (gate-closure correction): defer proof is
  `provenNotSubmitted` with a `waiting_before_accept` outcome —
  the journal writes `inject_started` before submit, so an
  `injectStarted === false` condition is unreachable post-claim.
  The body carries `provenNotSubmitted: true`,
  `proofOutcome: "waiting_before_accept"` and `reasonCode`; the server refuses when conclusive evidence
  exists. Anything else holds `in_doubt`. A result proves release only with
  `disposition:"deferred"`, `queueState:"pending"`,
  `attemptCountRestored:true`, an ISO `nextRetryAt`, and the exact
  full binding; anything else stays `canonical_pending`, no ACK.
- Daemon wiring: `S1CanonicalConfirmer` branches deferred to the
  defer endpoint before evidence mapping; response loss replays
  the identical body once (server dedupe); conflict/mismatch
  holds `canonical_pending`, no ACK. Server endpoint/migration is
  PR1.
- Owner risk if exact-run proceeds first: a post-claim busy/quota
  discovery burns the single attempt and holds the lane
  `canonical_pending` with no ACK until operator/server resolution;
  route rollback must wait for that resolution (plan v3 §4).

## G2 — Canonical confirm for non-evidence dispositions

- Endpoint: `POST /deliveries/:deliveryId/attempts/:attemptId/disposition-confirm`
  (node auth), body `{commandId, registrationId, claimLeaseId,
  disposition, reasonCode}`, idempotency key
  `<commandId>:confirm:<disposition>`.
- Dispositions and fixed queue effects: `deferred` → `pending`,
  `aborted_before_effect` → `pending`, `proven_not_submitted` →
  `pending` (retry backoff as v1 §4.4), `denied` → stays `claimed`
  under the lease (confirm records the denial; it neither releases
  nor ACKs). No `admissionId` is required — that is the point of
  the endpoint. A result claiming any other queue effect is
  unproven and holds `canonical_pending`. The disposition enum is
  closed and own-key only (prototype names such as `toString` are
  rejected), and a confirm result must echo the exact full binding
  plus the confirmed disposition; a result bound to another
  delivery/registration/lease proves nothing.
- Server must reject confirm for an attempt with recorded evidence
  or an accepted/in-doubt state; confirm never overrides evidence.
- Daemon wiring: aborted/proven-not-submitted/denied branch to
  disposition-confirm before evidence mapping, same replay/hold
  rules as G1. Server endpoint is PR1.

## G3 — Outstanding enumeration + continuity

- Endpoint: `POST /node/outstanding-check` (node auth) with body
  `{registrationId, journalAnchor:{journalId,lastSeq,lastHash}}`,
  one server transaction: anchor monotonic (same journal, seq
  non-regressing, equal seq ⇒ equal hash), open attempts scoped
  to recipient/registration projected to
  `admitted|in_doubt|ack_pending|canonical_pending`, single page
  cap 1000 — over cap is a conflict/hold, never a partial zero.
  The response is one page (`registrationId`, `snapshotVersion`,
  `requestCursor: null`, `nextCursor: null`, `continuityAnchor`,
  `attempts`) plus `providerThreadRefHash` (G6) and `provenance`
  (G5). Admission also carries/updates the journal anchor in the
  grant transaction. The client gate
  validates every page: same `registrationId`, same snapshot
  version, same well-formed anchor on every page (`journalId`
  non-empty, `lastSeq` a safe integer ≥ 1, `lastHash` a SHA-256
  digest), an `attempts` array, and a linked cursor chain — the
  first page's `requestCursor` is exactly null, every later page's
  `requestCursor` equals the previous page's `nextCursor`, and the
  final `nextCursor` is exactly null (non-final cursors non-empty
  and distinct). Linkage, not just cursor shape, is what proves
  completeness: a dropped middle page, a page spliced in from
  another enumeration, or reordered pages break a link and block
  (`outstanding_cursor_chain_invalid`), as do a premature null, a
  repeated cursor, a missing `requestCursor`, or pages after the
  end. Every attempt must carry its binding ids
  and a known open state; unknown/malformed states and duplicate
  `attemptId`s across pages block instead of being filtered away.
  Anchor mismatch, partial pagination, or a snapshot-version
  change mid-pagination blocks claim. A fresh empty journal
  (`lastSeq` 0) proves nothing.
- G3 is **nonwaivable** in the pre-claim gate below: only `closed`
  opens it. Neither named `owner_risk` nor `not_applicable` does.
- Client gate implemented and wired pre-claim. Server endpoint +
  anchor registration are PR1; scoped zero-outstanding evidence
  is produced fresh inside the exact-run window (plan v3 P8),
  never in advance — this is why G3 is nonwaivable.

## G4 — ACK-status lookup

- Lookup: `GET /deliveries/:deliveryId` (agent auth,
  recipient-scoped, side-effect-free) extended with `batchId`,
  `ackedAt` and `attemptEvidenceState` (PR1 G4); the daemon's
  ACK reconcile decides via `ackStatusDecision`.
- Client decision (`ackStatusDecision`): `acked` with exact batch +
  `ackedAt` proves completion; `claimed` under the same batch
  proves not-acked and permits exactly one lookup-gated re-ACK;
  `pending`/`dead_letter`/unknown/malformed stays `ack_unknown`,
  never a resubmit and never a blind duplicate ACK.
- Daemon wiring: ACK reconcile uses `ackStatusDecision`; a
  status without the extended fields holds `ack_unknown`
  (fail-closed, no blind re-ACK). Server fields are PR1.

## G5 — Claim/grant provenance fields

- Claim `deliveryAttempt` and admission grant must both carry
  `nodeId`, `registrationId`, `registrationGeneration`,
  `messageId`, `deliveryId`, `attemptId`, `routeEpoch`,
  `accountHomeIdentityHash`, `providerThreadRefHash`,
  server-bound. The daemon validates them on claim and grant and
  no longer falls back to local context; the outstanding-check
  provenance subset is validated pre-claim.
- Client check (`provenanceCheck`): a present-but-mismatched field
  holds before handler/submit; an absent field is labelled local
  provenance and must never be presented as server proof (v1 §1.6).
  `fullyServerBound` is required before the exact-run claim.
- Server fields on claim/grant/outstanding-check are PR1; the
  daemon holds on absent/mismatched provenance. Without full
  server provenance G5 is the one owner-risk candidate, named
  per gap in gatekeeper config or the claim blocks.

## G6 — Evidence thread/session-ref alignment

- Rule decided before claim (`evidenceRefGate` in the pre-claim
  gate): the outstanding-check returns the server-stored
  `providerThreadRefHash`; hash-bound mode fixes evidence to carry
  `registration.providerThreadRef` (digest-checked, mismatch
  blocks the claim), null-by-design fixes evidence to `null`. The
  mode is persisted in the composition state store so canonical
  resume after restart sends the same ref. No local config guess
  (`evidenceProviderThreadRef`) exists anymore.
- Provisioning stores the thread hash or not; the daemon reads
  the stored hash from the outstanding-check and fixes the mode
  pre-claim either way, never a mix discovered after submit.

## G7 — Receipt recovery after restart

- Receipt anchor persisted before send (final gate, after fresh
  permission, before permit consume): `commandId`,
  `correlationId`, `contentDigest`, `threadRefDigest`,
  `homeDigest`, `rolloutDigest`, opaque thread/home ids and
  `beforeRollout` id/offset/sequence/tail hash, in the composition
  state store. No anchor or a persist failure refuses the send
  proven-not-submitted. After restart, recovery tries
  `observeDigest()` (same `verifyReceipt` binding + hash chain,
  no payload, no lease) before the `in_doubt` block; exact match
  reconciles via the existing exact-receipt path (evidence →
  settled → ACK), any missing/mismatched digest stays `in_doubt`.
  Recovery never resubmits and never mints a replacement permit.
- Implemented daemon-side with wiring tests (crash-after-submit
  restart reconcile, anchor-persist failure refuses send). The
  operator exact-receipt path (v1 §4.9) remains the fallback when
  no anchor/receipt proof exists.

## Pre-claim gate

`dispositionGate` encodes plan v3 §0/§2.2: every gap must be
`closed` (implemented + evidenced), `not_applicable` with a
checkable reason, or `owner_risk` **named per gap** in the
gatekeeper config `ownerAcceptedGaps` (default empty). A blanket
acceptance opens nothing. The one exception is G3, which is
nonwaivable: only `closed` opens it, so scoped zero-outstanding
evidence can never be accepted away. The pre-claim gate computes
the gap states from live proof on every claim; the gate remains
shut for a real message until the PR1 server side is merged,
deployed and evidenced fresh in the window.
