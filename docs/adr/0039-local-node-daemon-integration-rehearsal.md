# ADR-0039 — Local Node Daemon integration rehearsal: one permit authority, explicit shape adapters, hold on unmappable dispositions

Status: Accepted for the narrow rehearsal only (Owner approval
2026-12-29). This ADR records composition decisions proven by the L3
fault-matrix rehearsal (`apps/local-node-daemon/test/integration/`).
It is not a merge-to-main, deploy, active-route or rollout approval,
and the adapters it describes live in test code until a production
composition root is approved.

## Context

Three reviewed slices meet for the first time on the integration
branch: S1 delivery admission/evidence (ADR-0035), the sidecar
journal (ADR-0037) and the Codex B wrapper (ADR-0038). The fault
matrix (F-01…F-08) identified three wiring blockers and one
predicted defect:

1. Two permit systems: the journal `SubmitPermit` (minted only after
   `inject_started` fsync, `consume(binding, nowMs)` throws) versus
   the wrapper `SidecarPermitAuthority` (`permitId` strings, issued
   before submit, replacement permits after proven-not-submitted).
2. Grant/binding shape mismatch: S1 `DeliveryOwnerBinding` (12
   fields, ISO timestamps, bare hex digest, `recipientAgentId` /
   `leaseId` names) versus the journal 15-field canonical projection
   (epoch ms, `sha256:`-prefixed digest). S1 does not return
   `messageId`, `registrationGeneration` or `accountHomeIdentity`.
3. Canonical dispositions without an S1 evidence kind:
   `deferred` and `aborted_before_effect` (and admission-denied
   without an `admissionId`) have no `EvidenceKind`.
4. Predicted defect: `Sidecar.runAttemptLocked` never called
   `grantRejectionReason`; a grant missing `injectPermission` threw
   `TypeError` after `intent_prepared`, and a grant missing
   `admittedAtMs`/`idempotentReplay` journaled and injected.

## Decision

### 1. One permit authority; the journal permit is the only grant

`JournalPermitAuthority` (rehearsal adapter) implements the wrapper
port by delegating to the journal `SubmitPermit` at the wrapper's
consume point — after wrapper preflight, synchronously, immediately
before `sendIfLoaded`. `inspectPermit` checks the bound wrapper
binding fingerprint, consumption state and journal expiry;
`consumePermit` calls `permit.consume(attemptBinding, nowMs)` and
maps its throw to `{ ok: false, code }`, so an expired permit
refuses proven-not-submitted instead of leaking as
`submit_exception` → false `in_doubt` (F-07c). The permitId presented
to the wrapper is derived from the durable `inject_started` record
(`journal-permit:<commandId>:<seq>`), never reminted. Lane
serialization and the same-command guard reuse the reference
`SidecarPermitAuthority.runSubmit`; its `issuePermit`/replacement
path is never used, and the adapter's own `issuePermit` refuses with
`submit_permit_replacement_forbidden`. No second independent grant
exists. F-06e is a negative control proving composition must use
exactly one authority (and one journal) per lane: two authorities
send twice for one command.

Expiry is aligned with S1: `now >= deadline` is expired for the
journal permit, final permission and wrapper Pool lease. The
pre-submit gate additionally requires `minValidityMs` of cover.

### 2. Explicit grant mapping with provenance; fail closed

`mapS1GrantToJournalGrant` maps field by field: renames
(`recipientAgentId`→`recipientId`, `leaseId`→`claimLeaseId`), digest
format (bare hex → `sha256:`-prefixed, verified against the binding
digest), ISO→epoch ms, and exact equality for every server-bound
field. Unknown keys on either shape hold. The three fields S1 does
not return — `messageId`, `registrationGeneration`,
`accountHomeIdentity` — are taken from the local binding/registration
context and marked in a `provenance` map
(`local_binding_context` / `local_registration_context`); they are
not server proof, and the exact-binding check for them is
tautological until the server binds them. Missing context holds
(`admission_grant_context_missing:<fields>`); missing/mismatched
server-bound fields hold
(`admission_grant_binding_mismatch:<fields>`); malformed scalars or
permission hold (`admission_grant_malformed`). Nothing is invented.

The reverse mappings are equally explicit:
`mapAdmissionRequestToS1` produces the flat S1 request and records
`journalAnchor` as a dropped field (S1 has no continuity registry —
F-04 gap). Permission recheck uses lookup semantics (current
permission, never a new grant), not admission replay. Wrapper
registration/delivery shapes are derived from the journal
registration/binding plus local composition config (model, policy,
home paths — not yet in the journal registration);
`generation := registrationGeneration` (`sessionGeneration` has no
wrapper field), correlation/evidence ids are deterministic per
command (`corr:<commandId>`, `ev:<commandId>`), and the payload
digest must equal the journal binding digest before any send.

### 3. Disposition → evidence mapping table; unmappable holds

| Canonical disposition | S1 evidence kind | sideEffect |
| --- | --- | --- |
| `delivered` (evidenceId required) | `accepted_to_session` | `accepted` |
| `failed_before_effect`, outcome `refused_before_accept` | `refused_before_inject` | `none` |
| `failed_before_effect`, outcome `failed_before_effect` | `failed_definite` | `none` |
| `reconciled_not_injected` (admissionId required) | `refused_before_inject` | `none` |
| `deferred` | — hold | — |
| `aborted_before_effect` | — hold | — |
| `failed_before_effect` without admissionId (admission denied) | — hold | — |
| `delivered` without evidenceId | — hold | — |

A hold returns `unknown` from canonical confirmation: the attempt
stays `canonical_pending`, the lane stays blocked, and no ACK is
issued. Forcing `aborted_before_effect` into `refused_before_inject`
was rejected because it would corrupt server retry/queue semantics.
Consequence proven by F-05: every pre-submit gate abort currently
ends `canonical_pending`, not settled, until the server gains a
release/confirm path for abort/deferred/admission-denied.
`providerSessionRef` is local composition context (the confirm
request does not carry it) and `providerThreadRef` stays `null`
(journal contract forbids sending it, although S1 evidence accepts
one); both are open decisions below.

Wrapper outcomes map through a second table
(`mapWrapperObservation`): `delivered` with evidence →
`delivered_evidence`; `submitted` alone → `ambiguous` (never
delivered); `in_doubt` → `ambiguous`; `waiting` proven-not-submitted
→ `waiting_before_accept` (deferred, therefore canonical hold);
`refused`/`retry` proven-not-submitted → `refused_before_accept`
(attempt finished before effect, never reinjected); anything else →
`protocol_mismatch`.

### 4. Grant intake validation in the sidecar (slice bug fix)

The predicted defect was reproduced before fixing: missing
`injectPermission` threw `TypeError` leaving only `intent_prepared`;
missing `admittedAtMs`/`idempotentReplay` injected. The minimal fix
adds structural intake validation
(`grantIntakeRejectionReason` in `packages/local-daemon/src/admission.ts`)
called by `Sidecar.runAttemptLocked` before `admission_granted` is
journaled: exact binding plus well-formed `admissionId`,
`admittedAtMs`, `idempotentReplay` and `injectPermission` fields.
It deliberately does not judge the permission verdict — a historical
grant may carry `allowed: false`, and the gate's fresh recheck is
the authoritative live check; calling full `grantRejectionReason`
at intake would permanently hold transient denials and still miss
`idempotentReplay`. Regression tests cover every structural variant
(journal suite) and the composed path (F-08).

### Harness placement

The rehearsal lives in `apps/local-node-daemon/test/integration/`
because that app is ESM with a `test/**/*.test.mjs` glob, so it can
import the wrapper modules directly and the journal's CommonJS
`dist` via `createRequire`; the journal package's explicit CJS test
list would need config changes and ESM interop. Harness code is
test-only: nothing under `src/` imports it and no production
entrypoint exists. The journal `dist` is gitignored build output, so
the app/root test scripts build `@kanso-relay/local-daemon` first;
after changing journal TypeScript, rebuild before running the
rehearsal directly with `node --test`.

## Consequences

- F-01…F-08 pass at L3 (32 integration tests) with sendCount 0/1,
  no ACK before canonical settled, `in_doubt` on ambiguity, and no
  ID remint on any retry/resume/reconcile path.
- Gate aborts (F-05) and admission-denied/deferred dispositions hold
  `canonical_pending` by design until the server mapping exists;
  this blocks lane progress and must be resolved before any active
  route.
- Admission response loss (F-02e) holds safely but is stuck: there
  is no lookup/resume admission port on the journal side, and
  `classifyRecovery` holds even when the server confirms a grant
  committed, because the local journal never retained it.
- Total journal loss (F-04) fails closed; `not_started` recovery is
  unreachable until S1 gains registered continuity and an
  authoritative outstanding endpoint.
- Pool-lease expiry after submit (F-07d) blocks wrapper receipt
  observation (`validateRegistration` checks lease expiry), landing
  the attempt in `in_doubt` until lease renewal allows reconcile.
  Whether observation should require a live inject lease is open.

## Open semantics decisions for Codex/Owner

1. Server binding of `messageId`, `registrationGeneration`,
   `accountHomeIdentity` in the grant (or removal from the journal
   canonical projection), so exact-binding checks stop being
   tautological for those fields.
2. Canonical confirm/release path for `aborted_before_effect`,
   `deferred` and admission-denied, or new evidence kinds with
   defined retry/queue semantics.
3. Admission lookup/resume port and recheck path (lookup vs replay)
   as the production contract; journal continuity registration and
   authoritative outstanding endpoint for F-04 recovery.
4. `providerSessionRef` provenance in evidence, and the
   `providerThreadRef` conflict (journal local-only vs S1 evidence
   field).
5. Wrapper `generation` semantics (registration vs session
   generation), correlation marker ownership, and where
   model/policy/home-path config lives in registration.
6. Receipt observation under an expired Pool lease; successor-node
   `reconcile_append` scope; journaling of late-receipt conflicts
   (currently throw-only).
7. L4 verification against real S1/PostgreSQL (admission CAS,
   evidence replay/conflict, guards) and L5 Windows/native
   qualification remain unproven by this rehearsal.

## Amendment 2026-12-29 — Codex I-01/I-02/I-03 and rulings 1–6

- **I-01 composed final gate.** Wrapper async observations
  (loaded threads, thread/model/policy, process/env, rollout/idle,
  lane wait) all complete before the authority fetches fresh
  exact-bound current permission. After that fetch resolves, only
  synchronous deadline validation, one-shot permit consumption and
  send initiation follow; no awaited verification is introduced
  afterwards. Revocation during any wrapper await or lane wait and
  equality-deadline expiry refuse proven-not-submitted with zero
  sends and zero ACK. After-send historical receipt handling remains
  separate; a revocation racing an already-linearized send is a
  distributed boundary.
- **I-02 distinct digests.** `serverDeliveryBindingDigest` is the
  bare-hex S1 attempt/ciphertext binding digest;
  `submittedContentDigest` is the `sha256:`-prefixed hash of exact
  submitted plaintext. Shared contract `AttemptDigestBinding` v1
  links both to recipient/message/delivery/attempt/command. Neither
  is relabelled or required to equal the other. FakeS1 persists its
  own server digest from ciphertext and never echoes a node-supplied
  plaintext digest; a contract test loads the actual S1
  `expectedPayloadDigest`/`evidencePayloadHash` source and crosses
  grant → adapter → wrapper delivery → evidence.
- **I-03 retained canonical payload.** Canonical evidence is minted
  once, including original `observedAt`, durably retained before
  confirmation, and replayed byte-identically after response loss,
  clock advance or restart. The fake compares the real S1 evidence
  hash including `observedAt`; same evidence ID with changed payload
  conflicts and never overwrites or remints IDs.
- **Ruling 1:** retain complete server-bound owner binding and both
  generations; only opaque account-home reference server-side;
  local-context provenance is an L3 assumption, not attestation.
- **Ruling 2:** deferred/aborted/admission-denied require an explicit
  canonical disposition/confirm-release contract; current
  `canonical_pending` hold remains correct, no fabricated evidence.
- **Ruling 3:** historical lookup/resume plus fresh permission, not
  grant-creating replay; server journal continuity/outstanding (O1)
  remains open until implemented and fault-tested against real S1.
- **Ruling 4:** provider session/thread provenance must be explicit;
  raw local refs never leave the machine and null is not a universal
  mapping where S1 registered a thread reference.
- **Ruling 5:** carry both generations, daemon-minted
  command/correlation/evidence IDs retained across retries, protected
  versioned local model/policy/home config bound to registration.
- **Ruling 6:** historical observation is separate from inject
  authority; expired inject/Pool lease forbids submit but not an
  otherwise authorized exact-history read. Successor
  `reconcile_append` remains a separate Owner-approved least-authority
  design; revoked-node credentials stay denied.

These rulings do not authorize merge, deploy, active route, auth
change or native qualification.

## Alternatives considered

- Issue both permits and consume in some order: rejected — either
  the journal permit is spent before wrapper awaits (expiry/revoke
  during preflight becomes unguarded) or after the send (consume is
  no longer a gate). Delegation at the wrapper consume point is the
  only ordering that keeps one grant and one gate.
- Call full `grantRejectionReason` at intake: rejected — see
  decision 4.
- Map abort/deferred to `refused_before_inject` to unblock
  settlement: rejected — fabricates server semantics and corrupts
  retry behaviour; hold is honest and visible.
- Put the harness in `packages/local-daemon/test/`: rejected — CJS
  explicit test list plus ESM wrapper imports; see placement above.
