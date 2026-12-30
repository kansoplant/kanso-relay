# Local Node Daemon — disposition & recovery contract v1

Status: **frozen v1 for the activation slice (packet 2026-12-29, R2/R3)**.
Implemented by `src/composition/` on top of the journal sidecar
(`packages/local-daemon`), the Codex B wrapper (`src/codex-b/`) and the
real Relay client (`src/relay/`). This document is the versioned table
R2 requires: every disposition state with its exact request / response /
auth / binding / idempotency, canonical server state, queue lease and
attempt effects, and the only next actions allowed.

Changing a state, a mapping or a next-action rule is a contract version
bump plus review; it is never a local code tweak. Where the current S1
server surface cannot express a disposition, the attempt is held
`canonical_pending` (or `evidence_pending`) with a reason code — the
daemon never synthesizes success, never ACKs, and never resubmits to
make the state look cleaner. Section 9 lists those gaps honestly; they
block canary until closed or explicitly accepted by the Owner.

## 1. Invariants (not negotiable in v1)

1. **One permit authority.** The journal `SubmitPermit`, minted only
   after `inject_started` is durable (segment fsync + anchor rewrite),
   is the only submit grant. The wrapper authority port delegates
   inspect/consume to it; `issuePermit` on the composition authority
   refuses. No replacement permit after ambiguity or crash; a
   proven-not-submitted outcome closes the attempt, and any retry is a
   new server attempt with a new command.
2. **Historical grant ≠ inject permission.** An admission grant proves
   admission committed at `admittedAt` for the exact binding. Injecting
   requires a fresh current-permission recheck, and that recheck is the
   **last await** before the synchronous consume + send boundary
   (section 5).
3. **ACK only after durable settled, and only for `delivered`.**
   `submitted` is not `delivered`; `delivered` is not `completed`.
   Non-delivered settled dispositions are canonical releases the server
   already applied to the queue; ACKing them would be a second, wrong
   effect, so the composition returns them without ACK.
4. **No blind POST retry.** A lost response to claim / admission /
   evidence / ACK is reconciled by lookup or by replaying the retained
   byte-identical idempotent payload — never by minting a new identity
   and never by resending a different body under the same identity.
5. **Recovery before claim, readiness before claim.** Every
   `single_route` run first resolves journal-open attempts and any
   pending ACK; only then checks Pool/quota/busy readiness; only then
   claims at most one entry (canary concurrency = 1, no general
   lane/priority in this slice).
6. **Fail closed on missing provenance.** Any server-bound field that
   is missing or mismatched holds before the handler/submit. Fields the
   server does not return are sourced from local registration/config
   and marked as local provenance, never presented as server proof.
7. **Two digests stay distinct.** `payloadDigest` in the journal and in
   S1 admission/evidence is the server delivery-binding digest
   (ciphertext-bound, bare hex on the wire, `sha256:`-prefixed in the
   journal). The wrapper delivery digest is the exact
   submitted-content digest. They are linked by the attempt digest
   binding check at submit time, never equated.

## 2. Identity, binding and command derivation

- `commandId` is derived deterministically, once per server attempt:
  UUID-shaped SHA-256 over
  `kanso-daemon-command-v1|<registrationId>|<attemptId>`. The same
  attempt always yields the same command across restarts (so admission
  lookup/replay after a crash uses the original identity), and two
  attempts can never share a command. The journal intent records it
  before admission is requested.
- `correlationId = corr:<commandId>`, wrapper `evidenceId =
  ev:<commandId>`; canonical evidence for non-delivered dispositions
  reuses `ev:<commandId>`. IDs are derived, never reminted on retry.
- Claim → `AttemptBinding` mapping (composition handler):

  | Binding field | Source | Provenance |
  | --- | --- | --- |
  | recipientId, messageId, deliveryId (= entry id) | claim entry/message | server |
  | attemptId, attemptNo, sessionGeneration, routeEpoch, capabilityVersion | `entry.deliveryAttempt` | server |
  | claimLeaseId | claim `batchId` (= attempt `leaseId`, validated) | server |
  | payloadDigest | `deliveryAttempt.payloadDigest` (string, bare hex) | server |
  | registrationId | claim attempt, must equal configured registration | server + config |
  | nodeId | local provisioning config; verified against grant binding | local until grant |
  | registrationGeneration, providerThreadRef, homeIdentityLocal, accountHomeIdentity, routeKind | local journal registration | local |
  | commandId | derived (above) | local, journaled in intent |

  A claim without a well-formed `deliveryAttempt` bound to the
  configured registration and lease holds (`claim_attempt_invalid` /
  `claim_attempt_mismatch`); it never downgrades to legacy handling.

## 3. Order of operations (single_route, concurrency 1)

```
runOnce:
  0. disabled/shadow handled by the relay runner (no claim path here)
  1. recovery: resolve open journal attempts + pending ACK (section 7)
       blocked -> held {disposition, code}; NO claim
  2. readiness: config/registration consistency, providerSessionRef,
       Pool pre-check, quota, wrapper verify (busy) 
       not ready -> deferred (pre-claim) or held; NO claim
  3. relay runOnce: health -> claim limit=1 -> validate claim binding
  4. handler: build AttemptBinding -> sidecar.runAttempt
       Pool pre_intent -> intent_prepared (fsync)
       -> admission POST (node auth) -> admission_granted (fsync)
       -> pre-submit gate: Pool recheck, wrapper preflight,
          current-permission recheck LAST (await)
       -> inject_started (fsync) -> mint journal permit
       -> wrapper submit: inspect, fresh verify, final permission
          gate (last await), synchronous expiry check, consume permit,
          exactly one sendIfLoaded(Hide::Never)
       -> observe exact receipt
       -> outcome_recorded (fsync)
       -> canonical evidence (retained payload, then POST)
       -> canonical_confirmed (fsync) -> settled (fsync)
  5. ACK (agent auth) only if settled disposition == delivered;
     ack intent is durable in the composition state store BEFORE the
     handler returns the settled outcome to the runner. Settled is
     not done by itself: only a proven ACK-completion marker bound
     to this journal + exact command/entry/batch (section 4.10)
     closes the attempt locally.
```

Lease renewal runs alongside steps 4–5 under the bounds in section 6.

## 4. Disposition table

Auth classes: **agent** = recipient agent token (`/queue/*`,
`GET /deliveries/:id`); **node** = delivery node token `kn_…`
(admission/evidence); **admin** = operator admin-scope agent token.
All POSTs use `redirect: "error"`; a 307/308 is outcome-unknown, never
a silent resend. Error body is `{error:{code,message,details?}}`;
delivery denial codes ride in `error.code`, guard detail codes in
`error.details.code`.

### 4.1 `delivered`

- **Entered when:** wrapper `observe` verifies the exact receipt
  (command/correlation/content-digest/thread/home/rollout + hash chain
  from the pre-submit snapshot) and canonical evidence confirms.
- **Request:** `POST /deliveries/:deliveryId/attempts/:attemptId/evidence`
  (node), kind `accepted_to_session`, `sideEffect:"accepted"`,
  exact binding fields (admissionId, commandId, registrationId,
  sessionGeneration, routeEpoch, providerKind `codex`,
  providerSessionRef, providerThreadRef, accountHomeIdentity,
  payloadDigest bare hex, observedAt minted once, outcomeDetailCode).
  Response `EvidenceResult{evidenceId,attemptId,deliveryId,
  evidenceState:"accepted_to_session",serverReceivedAt,
  idempotentReplay,actorKind:"node"}` is validated field-by-field; a
  malformed or mismatched 200 is `evidence_pending`, not success.
- **Idempotency:** evidence payload is retained durably before the
  first POST; replay is byte-identical (same `observedAt`), server
  dedupes on evidenceId + canonical payload hash, same id with a
  different payload is `evidence_conflict` and holds.
- **Canonical state:** attempt `accepted_to_session`, closed; queue
  entry stays `claimed` until ACK (ACK remains allowed after lease
  expiry for accepted attempts). Attempt count was burned at claim;
  no retry is created.
- **Next actions:** journal `settled`, then ACK exactly once per
  section 4.10. No resubmit, ever.

### 4.2 `deferred` (busy / quota / not ready)

Two sub-cases with different honesty:

- **Pre-claim deferred (the R3 path).** Readiness fails before claim:
  Pool check denied/unknown/stale, quota not known-fresh, or wrapper
  `verify` reports `waiting` (busy/hidden-waiting). **No claim is
  made, `attempt_count` does not move, nothing is journaled as an
  attempt, no ACK.** Next action: a later run re-checks readiness.
  This is the only defer that does not burn retry budget today.
- **Post-claim deferred.** Busy is discovered after claim (gate
  preflight not idle, or wrapper submit `waiting` proven
  not-submitted after `inject_started`). The journal disposition is
  `deferred`/`aborted_before_effect`, but S1 has **no defer/release
  endpoint and no deferred evidence kind** (gap G1/G2), so the attempt
  is held `canonical_pending` with code
  `canonical_disposition_unmappable:deferred` (or
  `…:aborted_before_effect`), **no ACK**, send count 0. The claim
  already incremented `attempt_count` — v1 cannot undo that; the
  contract requires the server defer/release in section 9 to restore
  retry budget. Lease renewal (section 6) holds the entry while
  canonical-pending; if the lease expires after admission the server
  sweep moves the attempt to `in_doubt`, which is why post-claim
  defer must not be treated as a routine path until G1/G2 close.

### 4.3 `denied` (admission definitively denied)

- **Entered when:** admission POST returns a definite denial
  (`admission_conflict`, `in_doubt_hold`, `stale_epoch`,
  `stale_generation`, `lease_expired`, `binding_mismatch`,
  `capability_mismatch`, `terminal_delivery`)
  with no grant committed for this command. A lost response is never
  `denied` — it is reconciled by lookup first (section 7).
  `registration_revoked` is deliberately not in this list: the node
  guard and the admission service surface the same code, so the
  daemon cannot prove no earlier grant exists; it holds for the
  operator path (section 8) instead of settling as denied.
- **Canonical state:** attempt remains `not_admitted` (or owned by
  another command); queue entry still `claimed` under the lease.
  Journal records `admission_denied`, disposition
  `failed_before_effect` locally.
- **Gap:** there is no evidence path without an `admissionId` and no
  canonical confirm/release for denied attempts (G2), so composition
  state is `denied` held as `canonical_pending`
  (`canonical_admission_id_missing`), **no ACK**, send count 0.
  Next actions: operator/server disposition only; a later claim after
  lease expiry creates a fresh attempt server-side, but the local lane
  stays blocked until the canonical gap closes or an operator
  disposition is recorded. Duplicate command (same commandId already
  bound to a different attempt/binding) lands here via
  `admission_conflict`.

### 4.4 `proven_not_submitted`

- **Entered when:** zero-send is proven: pre-submit gate failure,
  wrapper final-gate refusal (permission revoked/expired during an
  await), wrapper `refused`/`retry` with `provenNotSubmitted`, or
  recovery classification of an intact journal with no
  `inject_started`.
- **Request:** canonical evidence kind `refused_before_inject`,
  `sideEffect:"none"`, exact binding (node auth), same retention /
  byte-identical replay rules as 4.1. Requires an `admissionId`; the
  no-admission sub-case is `canonical_pending` (G2).
- **Canonical state:** attempt `refused_before_inject`, closed; server
  releases the queue entry to `pending` with retry backoff if it is
  still claimed under this lease. Journal settles as
  `failed_before_effect` (route outcome) or `reconciled_not_injected`
  (recovery proof). **No ACK** — the server already requeued.
- **Next actions:** a new attempt may be claimed later by the server
  queue semantics; the same attempt/command is never reinjected and
  no replacement permit is issued for it.

### 4.5 `failed_before_effect`

- **Entered when:** route outcome `failed_before_effect` /
  `refused_before_accept` proven before any session effect, with an
  admission grant.
- **Request:** evidence kind `failed_definite` (outcome
  `failed_before_effect`) or `refused_before_inject` (other
  proven-before-accept outcomes), `sideEffect:"none"`, node auth,
  retained byte-identical payload.
- **Canonical state:** attempt `failed_definite` /
  `refused_before_inject`, closed; queue released to `pending` with
  backoff under the same lease predicate as 4.4. Journal `settled`
  disposition `failed_before_effect`. **No ACK.**
- **Next actions:** server-side retry as a new attempt only.

### 4.6 `admitted_without_submit`

- **Entered when:** a grant is committed server-side (journal
  `admission_granted`, or found by recovery lookup) and the journal
  proves no `inject_started` (intact journal, no torn tail): crash
  after admission, or gate abort before canonical confirmation.
- **Rule:** the historical grant is **not** resumed into a submit
  after restart in v1, even with fresh permission — the sidecar has
  no resume-grant path and the permit/journal ordering cannot be
  reconstructed honestly. Recovery reconciles it as
  `proven_not_submitted` (4.4) using the looked-up grant's
  `admissionId` for evidence; if the journal lacked the grant record,
  recovery first journals the exact looked-up grant
  (`admission_granted` with retained grant facts) after validating
  its binding field-by-field, then reconciles.
- **Canonical state until reconciled:** attempt `admitted`; lease
  expiry sweep would move it to `in_doubt`, so recovery runs before
  any new claim and renews/holds per section 6. Send count 0.

### 4.7 `evidence_pending`

- **Entered when:** the disposition is mappable to an evidence kind,
  the payload is retained durably, but server confirmation is unknown:
  POST response lost (after one byte-identical replay), network
  unavailable, malformed/mismatched `EvidenceResult`, or
  `evidence_conflict`.
- **Next actions:** replay the retained payload byte-identically on a
  later run (`resumeCanonical`); never remint `evidenceId` or
  `observedAt`, never edit the payload. **No ACK, no resubmit, lane
  blocked.** `evidence_conflict` additionally requires operator
  review; the retained payload is never overwritten.

### 4.8 `canonical_pending`

- **Entered when:** a local disposition exists but no valid server
  confirmation path exists or the confirmer cannot prove the server
  recorded it: unmappable disposition (`deferred`,
  `aborted_before_effect`), missing `admissionId`, missing
  `providerSessionRef`, or a definite evidence denial that is not a
  conflict (e.g. `binding_mismatch`, `receipt_insufficient`).
- **Next actions:** hold with reason code; retry confirmation only
  when the cause is transient; otherwise operator/server-contract
  resolution (section 9). **No ACK, no resubmit, lane blocked**
  (concurrency 1: no new claim while canonical-pending).

### 4.9 `in_doubt`

- **Entered when:** ambiguity after a possible submit: wrapper
  `in_doubt`, `submitted` without exact receipt, submit exception,
  crash with `inject_started` and no outcome, torn journal tail after
  admission, or server sweep `lease_expired_after_admission`.
- **Canonical state:** server attempt `admitted` until an
  `in_doubt_report` evidence or the expiry/revoke sweep moves it to
  `in_doubt`; queue entry is never requeued while admitted/in-doubt
  (claim/requeue predicates exclude it). Journal `in_doubt`; **never
  settled, never ACKed, never reinjected, no replacement permit.**
- **Next actions (only):** exact-receipt reconcile
  (`reconcileInDoubt` with operator-supplied `evidenceId` +
  `receiptRef` proof, then evidence 4.1 → settled → ACK);
  proven-not-injected reconcile only where classification proves it
  (never from `inject_started` alone); or operator disposition
  (section 8). Payload is never retained locally, so post-restart
  receipt observation by content is not available in v1 (gap G7).

### 4.10 `ack_unknown`

- **Entered when:** `settled`/`delivered` is durable but no proven
  ACK-completion marker bound to this journal + exact
  command/entry/batch is durable in the state store — including a
  crash or write failure between journal-settled and intent-write,
  a lost state file, a marker from another journal, or a crash at
  ACK completion/intent-clear — or the ACK POST response is
  lost/malformed, or the result is `missing` for the entry. A
  missing intent is reconstructed exactly from the journal binding
  (every journal record for the command must carry the same
  delivery/claim lease) and made durable before any server ACK
  call; an intent bound to no settled/delivered journal attempt, or
  a mismatched intent, holds and is never ACKed from the store
  alone.
- **ACK request:** `POST /queue/ack` (agent) `{batchId, entryIds:[id]}`;
  response `AckResponse{batchId,acked,missing}` validated exactly
  (acked = [entry], missing = []). HTTP 200 alone proves nothing.
- **Reconcile before any re-ACK:** `GET /deliveries/:deliveryId`
  (agent, recipient-scoped) → `queueState`. `acked` ⇒ ACK landed,
  clear intent, report reconciled. `claimed` ⇒ proven not acked;
  re-ACK the same batch/entry once (server ACK is idempotent; this is
  lookup-gated, not blind). `pending`/`dead_letter`/lookup failure ⇒
  stay `ack_unknown` held for operator; **never resubmit the message**
  (accepted evidence blocks re-claim server-side). No new claim while
  `ack_unknown` is unresolved. Only a proven ACK (exact ACK response,
  or lookup `queueState=acked`) records the completion marker, in the
  same atomic state persist that clears the intent; if that persist
  fails, the attempt stays `ack_unknown` and recovery retries the
  lookup. Every settled/delivered attempt lacking its marker is
  reconciled, in journal order, before any new claim.
- **Gap:** the delivery-status read is a partial ACK lookup (no
  batchId/ackedAt, agent auth only); a dedicated side-effect-free
  own-entry ACK-status contract is required in section 9 (G4).

## 5. Current-permission deadline and fencing

- Server `injectPermission{allowed,checkedAt,validUntil,denialCode}`:
  `validUntil = min(claim lease expiry, message expiry)`. Denied
  carries a definite `denialCode` and `validUntil:null`; malformed or
  contradictory permission is unknown and fails closed.
- Permission is evaluated live against: attempt state `admitted` and
  not closed, entry `claimed` under the attempt lease with live
  `leasedUntil`, message not expired/held, capability version, node
  active and owning, registration active and matching
  node/recipient/sessionGeneration, route `admission_required`
  pointing at the registration with matching `routeEpoch`.
  Fencing counters are therefore `routeEpoch` + `sessionGeneration`
  (server), registration generation (local), claim lease id, and Pool
  `fencingEpoch` (local) — a move in any of them denies or stales the
  attempt before submit.
- Local gate: fresh recheck is the last await in the pre-submit gate
  and again the wrapper final gate after wrapper awaits. After it
  resolves, only synchronous checks run: `now >= validUntilMs` is
  expired, permission must cover `minPermissionValidityMs`
  (default 5 s) at gate exit, Pool lease must cover
  `minLeaseValidityMs` (default 5 s), preflight must be fresh
  (`preflightMaxAgeMs`, default 5 s). The journal permit expires at
  `min(permissionValidUntil, poolLeaseExpiry)` and `consume` rechecks
  expiry synchronously immediately before the one send.
- Clock skew: permission times are server times judged against the
  local clock. Composition bounds |local − server `checkedAt`| by
  `maxClockSkewMs` (default 30 s); beyond it permission is unknown and
  the gate fails closed (`inject_permission_clock_skew`). Operators
  must keep the node clock synced; widening the bound is a contract
  change, not a retry knob.
- Permission revoked during any await (lease expiry, registration/node
  revoke, epoch/generation move, hold) is caught by the final gate:
  refused proven-not-submitted, send count 0, disposition per 4.4.

## 6. Queue lease renewal bounds

- Claim lease: `CLAIM_LEASE_SECONDS = 300`. Renew:
  `POST /queue/renew` (agent) `{batchId}` →
  `RenewResponse{batchId,leaseSeconds,leasedUntil,renewed,
  notRenewable}`; server cap `MAX_LEASE_RENEWALS = 10`, renewal
  extends from now (no accumulation), stale route epoch is fenced
  with `stale_epoch`, expired/capped/acked batches fail definitively.
- Composition lease keeper: starts at claim, renews at one third of
  the remaining lease via an injected timer, validates the response
  binding (`batchId`, entry in `renewed`, future `leasedUntil`),
  stops at settled/ACK or terminal hold, and never renews beyond
  `maxRenewals` (default 9, one below the server cap) or past an
  overall deadline (`leaseHoldDeadlineMs`, default 25 min).
- Renewal failure before submit does not create permission: the
  permission deadline still governs the send. Renewal exhaustion or
  fencing loss while canonical-pending/in-doubt is reported held
  (`lease_renewal_exhausted` / server code); expiry after admission
  degrades server-side to `in_doubt` (4.9) — never to a resend.
- Post-claim defer holding a lease is bounded by the same keeper;
  there is no unbounded claim ownership while waiting (R3).

## 7. Recovery classification (before claim)

Journal + server state decide; loop state is never truth. One open
attempt blocks the lane (concurrency 1).

| Journal state | Server check | Action |
| --- | --- | --- |
| settled/delivered, no proven ACK-completion marker for this journal+binding (intent present, missing, or state file lost) | delivery-status lookup | reconstruct exact intent from journal if missing, then 4.10 reconcile; no claim until every such attempt resolves |
| settled/delivered + proven completion marker, intent lingering | — | clear intent durably; no claim until cleared |
| disposition, not settled | — | `resumeCanonical` only (evidence replay / hold); if settles delivered, ACK path |
| `in_doubt` / ambiguous outcome | — | hold; operator exact-receipt reconcile only; no claim |
| `inject_started`, no outcome | — | `in_doubt`; no resubmit, no claim |
| `admission_granted`, no inject | lookup grant (node) | `admitted_without_submit` → reconcile proven-not-submitted (4.6) |
| `intent_prepared` / `admission_unknown` | lookup by commandId | grant found → 4.6; proven none (404, owning node) → reconcile attempt, canonical-pending gap G2; unknown/revoked → hold |
| torn tail after admission | — | `in_doubt` (proof destroyed); hold |
| no open attempt, journal+anchor intact | — | claim allowed after readiness |
| journal/anchor missing or mismatched | — | hold `missing_journal_or_anchor`; never provision silently (7.1) |

Admission response loss inside a run: lookup
`GET /deliveries/:id/attempts/:attemptId/admission?commandId=…`
(node, owning node only) returns the historical grant with **fresh**
permission. Only if lookup proves no grant for this exact command may
the adapter re-POST the **same** commandId+binding once — the server
replay-or-conflict CAS makes that idempotent; it never mints a new
command or a second grant identity. A replayed grant with
`allowed:false` is retained for evidence reconciliation and never
injects.

### 7.1 Missing journal / anchor and outstanding enumeration

Normal journal open never creates anything: missing directory,
missing anchor, or anchor/journal mismatch fails closed in the
journal package. Composition surfaces that as held
`missing_journal_or_anchor` and does not claim. A single delivery
lookup cannot prove nothing is outstanding after local state loss.
Recovery from missing local state requires **server outstanding
enumeration** (gap G3, required contract in section 9) or an explicit
operator disposition; fresh-journal provisioning is an operator act
outside the run loop and is never inferred from an empty directory.

### 7.2 Composition state store

Evidence payloads, ack intent and ACK-completion markers live in one
versioned state file beside the journal (never inside the project
repo): atomic tmp-write + fsync + rename + directory fsync on POSIX;
Windows durability is team D's native binding and is not claimed
here. A corrupt/unreadable store holds everything
(`composition_state_corrupt`) — evidence replay and ACK reconcile
must never guess. A missing store is never proof of completion:
settled/delivered attempts re-reconcile by lookup, and continuity
loss is recorded scoped to the journal attempts that existed while
the store was missing, so reconstructing an intent into a fresh
store does not mask the evidence-loss guard for them. The store
holds metadata and evidence payloads only: no message content, no
tokens, no absolute home/rollout paths.

## 8. Revoked node / registration operator path

Revocation is immediate: the node guard denies admission/evidence/
lookup for a revoked node (`403`, detail `registration_revoked`), and
revoking a node/registration moves its admitted attempts to
`in_doubt` server-side. The daemon **never falls back to another
credential** (agent token, successor node, predecessor token) to
finish an old attempt; it holds with `registration_revoked` /
`revoked_node_operator_path` and stops claiming.

Authorized operator paths (admin scope, audited, metadata-only):

- `POST /deliveries/:id/attempts/:attemptId/reconcile-evidence` —
  append the exact retained evidence payload to the historical
  attempt. Grants no admission/inject rights, revives nothing.
- `POST /deliveries/:id/reconcile` — `dead_letter` or
  `manual_redeliver` (the latter requires
  `acknowledgeDuplicateRisk:true`) for in-doubt/accepted holds.
- `POST /deliveries/:id/redeliver` — dead-lettered deliveries only.
- `GET /delivery-holds?state=in_doubt` (admin) — hold enumeration for
  operators; it is not a node outstanding contract (G3).

After an operator disposition, the local journal is reconciled by
proof (exact receipt / proven-not-injected / operator record) before
the lane reopens; expiry or lease release alone never proves
non-submission.

## 9. Server contract gaps (honest list; canary blockers)

Current S1 surface used: `POST /queue/claim|ack|renew`,
`POST …/admission`, `GET …/admission?commandId=`,
`POST …/evidence`, `GET /deliveries/:id`, admin operator endpoints
above. The following are **required** by this contract and do not
exist yet; composition holds instead of synthesizing:

- **G1 — Post-claim defer/release.** No race-safe release that returns
  a claimed entry to pending without burning `attempt_count`, with
  bounded ownership/renewal and exhaustion disposition (R3).
  Required: node/agent-authenticated defer for the exact
  attempt+lease+command, idempotent, restoring retry budget and
  setting `next_retry_at`, refusing after `inject_started` ambiguity.
- **G2 — Canonical confirm/release for non-evidence dispositions.**
  `deferred`, `aborted_before_effect`, admission-`denied`, and
  not-admitted proven-not-submitted have no confirm path (evidence
  requires an admission and one of four kinds). Required: disposition
  confirm endpoint keyed by commandId+disposition, exact binding,
  idempotent, with defined queue/attempt effects per disposition.
- **G3 — Outstanding enumeration + continuity.** No node-scoped
  enumeration of outstanding admitted/in-doubt/canonical-pending
  attempts with pagination and snapshot continuity, and admission
  does not register the journal anchor (`journalId/lastSeq/lastHash`
  is dropped by the adapter and recorded as such). Required:
  caller-derived registration scope, cursor pagination with a
  snapshot version, continuity anchor registration/check, no content.
- **G4 — ACK-status lookup.** Only the partial delivery-status read
  (4.10). Required: side-effect-free own-entry lookup returning
  queue state, batch, ackedAt and attempt evidence state.
- **G5 — Claim/grant provenance fields.** Claim attempt and grant
  binding omit `nodeId` (grant has it; claim does not),
  `registrationGeneration`, `messageId` (grant), and
  `accountHomeIdentity`; those checks are local-provenance until the
  server binds them.
- **G6 — Evidence thread-ref conflict.** Server evidence binding
  checks `providerThreadRef` against the registration hash when one
  is stored, while the local projection rule forbids sending the
  thread ref. Composition sends `null` by default (config
  `evidenceProviderThreadRef` may opt in explicitly); if provisioning stored a thread hash, evidence holds
  `binding_mismatch` → `canonical_pending` until provisioning or the
  contract is aligned. `providerSessionRef` must likewise match the
  registration hash; composition requires it in config before claim.
- **G7 — In-doubt receipt observation after restart.** Payload and
  pre-submit rollout snapshot are not retained (by design), so exact
  receipt re-observation needs an operator proof input or a
  digest-only seam contract (team C).

Until G1/G2 close, post-claim busy/denied/aborted attempts hold the
lane as `canonical_pending`; until G3 closes, missing local state is
an operator incident, not a restart. These are the exact conditions
Gate 4 canary must not start under without Owner-accepted risk.

## 10. Sidecar ↔ disposition mapping (code: `disposition.mjs`)

| Sidecar result / journal | Composition disposition |
| --- | --- |
| settled `delivered` | `delivered` (then ACK; `ack_unknown` on ACK loss) |
| settled `failed_before_effect` | `failed_before_effect`, no ACK |
| settled `reconciled_not_injected` | `proven_not_submitted`, no ACK |
| settled `deferred`/`aborted_before_effect` | unreachable today (G2); if server confirms later: `deferred`/`proven_not_submitted`, no ACK |
| canonical_pending, evidence retained/attempted | `evidence_pending` |
| canonical_pending, unmappable/no admission/no session ref | `canonical_pending` (denied/deferred reason preserved) |
| hold_unknown (admission unknown) | `admitted_without_submit` if grant proven, else held `canonical_pending` with admission reason |
| in_doubt | `in_doubt` |
| readiness fail pre-claim | `deferred` (pre-claim) |
| admission definite denial | `denied` held canonical-pending |

Reason codes are stable snake_case strings; the registry lives in
`src/composition/disposition.mjs` and is asserted by tests.
