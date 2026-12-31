# Local Node Daemon — disposition contract v2 (G1–G7 closure)

Status: **contract + client reference implementation + tests on branch
`feat/p3-disposition-g1-g7`, base `main` `b81383d` (2026-12-30);
server implementation for G1–G5 + P8/P10 in ADR-0046 (Step E PR1,
2026-12-31, not merged/deployed).** The server shapes differ from
the sketches below where the gate-closure plan amended them:
outstanding is `POST /node/outstanding-check {registrationId,
journalAnchor}` (single capped page, anchor validated/advanced
server-side, response also carries `providerThreadRefHash`), defer
proof is `provenNotSubmitted` (including `waiting_before_accept`),
claim/grant provenance carries home/thread **hashes**, and route
cutover takes an `expectedEpoch` CAS. Daemon wiring to these
endpoints is Step E PR2; until it lands and deploys, the pre-claim
gate stays shut.
This document closes the seven gaps listed in disposition contract
v1 §9 at the contract level, per plan v3 §2.2 (one-message plan,
2026-12-30). It does **not** by itself close them in production:
each gap below states the server implementation still required, and
the pre-claim gate (plan v3 §0) stays shut until that implementation
is merged, deployed to trial, and evidenced — or the Owner accepts
the named risk for the exact-run. No exact-run, no real message, and
no route change is authorized by this document.

Client rules are implemented and tested in
`src/composition/disposition-v2.mjs`
(`test/composition/disposition-v2.test.mjs`, 24 tests). V1 invariants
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
- Client rule: a defer request is built only on explicit
  pre-inject proof (`injectStarted === false`). After
  `inject_started` is durable zero-send is unprovable and the
  attempt holds `in_doubt` (v1 §4.9); a missing or non-boolean
  inject state proves nothing and also holds `in_doubt` — it never
  defaults to "not started". A result proves release only with
  `disposition:"deferred"`, `queueState:"pending"`,
  `attemptCountRestored:true`, an ISO `nextRetryAt`, and the exact
  full binding; anything else stays `canonical_pending`, no ACK.
- Still required: server endpoint + migration for the idempotency
  record, race tests (defer vs lease-expiry sweep, defer vs
  evidence, double defer). Until then post-claim defer keeps
  `canonical_pending` exactly as v1 §4.2 describes.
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
- Still required: server endpoint + tests. Owner risk if deferred:
  same hold as G1 for denied/aborted attempts.

## G3 — Outstanding enumeration + continuity

- Endpoint: `GET /node/outstanding?cursor=…` (node auth,
  caller-derived registration scope, metadata only, no content).
  Response pages carry `registrationId`, one `snapshotVersion`,
  `requestCursor` (the cursor the page was fetched with, echoed by
  the server; null for the first page), `nextCursor` (null on the
  last page), the registered `continuityAnchor`
  `{journalId,lastSeq,lastHash}`, and attempts
  (`{deliveryId,attemptId,commandId,state}`) in states
  `admitted|in_doubt|canonical_pending|ack_pending`.
- Admission registers the journal anchor (`journalId/lastSeq/
  lastHash`) instead of dropping it (v1 §9 G3). The client gate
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
- Client gate implemented (`outstandingGate`). Still required:
  server endpoint, anchor registration at admission, and — at
  exact-run time — scoped evidence of zero outstanding in the
  Coordinator scope (plan v3 P8). That evidence cannot be produced
  in advance; it is an exact-run packet item, not an Owner risk
  acceptance — this is why G3 is nonwaivable.

## G4 — ACK-status lookup

- Endpoint: `GET /deliveries/:deliveryId/ack-status` (agent auth,
  recipient-scoped, side-effect-free) returning
  `{deliveryId, queueState, batchId, ackedAt, attemptEvidenceState}`.
- Client decision (`ackStatusDecision`): `acked` with exact batch +
  `ackedAt` proves completion; `claimed` under the same batch
  proves not-acked and permits exactly one lookup-gated re-ACK;
  `pending`/`dead_letter`/unknown/malformed stays `ack_unknown`,
  never a resubmit and never a blind duplicate ACK.
- Still required: server endpoint (v1 §4.10 partial read remains the
  fallback until then). Owner risk if deferred: `ack_unknown`
  reconciliation depends on the partial read; a lost ACK response
  may need operator confirmation before route rollback.

## G5 — Claim/grant provenance fields

- Claim `deliveryAttempt` and admission grant must both carry
  `nodeId`, `registrationId`, `registrationGeneration`,
  `messageId`, `deliveryId`, `attemptId`, `routeEpoch`,
  `accountHomeIdentity`, server-bound.
- Client check (`provenanceCheck`): a present-but-mismatched field
  holds before handler/submit; an absent field is labelled local
  provenance and must never be presented as server proof (v1 §1.6).
  `fullyServerBound` is required before the exact-run claim.
- Still required: server fields on claim/grant + contract tests.
  Owner risk if deferred: binding rests partly on local config; a
  mis-provisioned registration could pass local checks that server
  binding would have caught.

## G6 — Evidence thread/session-ref alignment

- Rule decided before claim (`evidenceRefGate`): if provisioning
  stored a `providerThreadRef` hash, evidence must carry the
  matching thread ref (digest-checked) or the claim is blocked —
  the failure must not be discovered as `binding_mismatch` after
  submit. If no hash is stored, evidence sends `null` by design and
  sending a ref is itself a hold. `providerSessionRef` is required
  in config before claim in both modes.
- Still required: provisioning decision — store the thread hash and
  opt in to sending the ref, or store no hash. That choice belongs
  to provisioning/Owner scope (plan v3 §5); the contract supports
  either but not a mix. Owner risk if undecided at exact-run:
  evidence holds `canonical_pending` after a real submit, blocking
  ACK and route rollback.

## G7 — Receipt recovery after restart

- Digest-only seam: before submit the journal records
  `commandId`, `correlationId`, `contentDigest`,
  `threadRefDigest`, `homeDigest`, `rolloutDigest`. After restart,
  a digest-only receipt proof (no payload, no rollout snapshot, no
  absolute paths) is compared field-by-field
  (`receiptRecoveryDecision`); full match reconciles as delivered
  (then evidence → settled → ACK per v1), any missing/mismatched
  digest stays `in_doubt`. Recovery never resubmits and never mints
  a replacement permit; receipt identity is not duplicated because
  reconciliation keys on the original `commandId`.
- Still required: wrapper/native digest-only proof producer (team C
  seam) and a restart-recovery test on the trial machine. Until
  then the operator exact-receipt path (v1 §4.9) is the only exit.
  Owner risk if deferred: a crash after submit leaves `in_doubt`
  requiring operator proof; route stays held meanwhile.

## Pre-claim gate

`dispositionGate` encodes plan v3 §0/§2.2: every gap must be
`closed` (implemented + evidenced), `not_applicable` with a
checkable reason, or `owner_risk` **named per gap** in the
exact-run approval. A blanket acceptance opens nothing. The one
exception is G3, which is nonwaivable: only `closed` opens it, so
scoped zero-outstanding evidence can never be accepted away. Current
classification on this branch: contract+client+tests done for
G1–G7; server implementation open for G1–G5, provisioning decision
open for G6, native proof producer open for G7, scoped outstanding
evidence due at exact-run for G3. The gate therefore remains shut
for a real message until those land or the Owner accepts the named
risks above.
