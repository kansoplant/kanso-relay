# ADR-0037 — Local daemon sidecar journal slice: durable journal, static registration, Pool lease check, in_doubt settlement

- Status: Proposed (2026-12-29, sidecar journal slice on base
  `97ed078a`; merging this change is the acceptance record). Spec:
  local node daemon sidecar journal specification dated 2026-12-29
  (plan v0.3 §10–§11 and reuse-gate addendum G1/G2 remain normative
  for ownership). This change is a library slice only: no daemon
  entrypoint, no active delivery path, no merge/deploy implied.

## Context

The Local Node Daemon plan keeps queue/claim/auth/audit on the KANSO
Relay server and eligibility/lease ownership in Pool. The local
sidecar still needs its own durable record of delivery attempts so a
crash after server admission cannot turn into a duplicate inject.
Upstream journal code was not adopted for this: its Windows platform
layer is a shim, so fsync/ACL/no-follow/reparse safety there is not
evidence on Windows (addendum G1). Journal, registration, thin router
and settlement are therefore new KANSO code (direction C), while the
qualified Codex seam (direction B) stays a separate, narrow concern
outside this slice.

## Decision

Add `packages/local-daemon` (`@kanso-relay/local-daemon`), zero
runtime dependencies, implementing:

- an append-only, fsync-before-next-step journal with framed,
  hash-chained records, torn-tail sealing with `recovery_hold`,
  mid-journal corruption failing closed, a derived-only snapshot,
  capacity caps and a single-writer lock;
- a continuity anchor outside the journal directory (genesis
  `journalId` + tail seq/hash, atomically rewritten after every
  append): normal open never creates anything, and a missing,
  empty, truncated or replaced journal -- or a missing anchor --
  fails closed instead of being treated as a fresh empty journal;
  only explicit provisioning creates a journal+anchor pair, and it
  refuses to recreate over a surviving anchor or adopt a journal
  whose anchor is missing;
- Windows ACL/reparse safety as pure policy functions over inspector
  facts, testable on Linux, with the native Windows inspector absent
  and therefore fail-closed until Windows qualification supplies it;
- a static registration binding exactly one recipient, one home, one
  thread and one route, with monotonic generation and exact binding
  checks; unknown fields (credentials, account lists) are rejected;
- a Pool lease *check* interface for the configured home only:
  `unknown`/stale/mismatch fail closed, no credential read, no
  account selection or rotation;
- the locked attempt order (intent fsync → admission →
  `inject_started` fsync → exactly one submit → outcome fsync →
  server canonical confirmation → `canonical_confirmed` fsync →
  `settled` fsync → disposition return, only then caller ACK), with
  ambiguous outcomes and post-inject exceptions held as `in_doubt`,
  blocking the lane and never reinjecting; recovery classification
  follows the spec §8.2 table;
- a canonical gate on every disposition (delivered, deferred,
  failed-before-effect including admission denied,
  aborted-before-effect, reconciled-not-injected): `settled` is
  journaled only after the server canonically confirms the exact
  disposition, unknown confirmation leaves the attempt
  `canonical_pending` and lane-blocking, and only a journaled
  `settled` closes an attempt;
- serialization of mutating operations per journal plus coalescing
  of concurrent same-`commandId` calls onto one in-flight run, so
  concurrent calls can never submit twice.

Admission/canonical confirmation, the submit route and the Pool
checker are injected interfaces because their wire contracts are
still open points (O1/O3/O4); admission and canonical requests carry
the journal continuity anchor so the server can reject a
regressed/divergent anchor and `commandId` reuse (server side is
part of O1). Health output is redacted counts/reason codes.

## Consequences

- Duplicate inject after a crash is prevented by journal evidence,
  at the cost of head-of-line blocking while an attempt is
  `in_doubt` or awaiting canonical confirmation (spec open point
  O5, accepted for the one-thread MVP).
- Journal loss/replacement is detected locally against the external
  anchor; coordinated rollback of both journal and anchor is not
  locally detectable and relies on the server-side anchor/commandId
  checks in O1. Pre-anchor slice journals are refused, not adopted.
- No Windows durability, fsync or ACL claim is made by this slice;
  journal open on Windows fails closed without a native inspector,
  and active use still requires the Windows qualification in spec
  §10.2, including a native inspector/lock/directory-flush and
  write-through anchor-replace binding.
- The POSIX single-writer lock fails closed after a crash until an
  operator removes it; the Windows binding must use an OS lock
  released on process death.
- Root `build`/`test`/`typecheck` scripts include the new package;
  `pnpm-lock.yaml` must be refreshed by `pnpm install` for the new
  workspace package before CI installs with a frozen lockfile.

## Alternatives considered

- Adopting the upstream journal/registration contracts: rejected in
  addendum G1 (Windows shim; foreign ownership model).
- SQLite or a database file for the journal: heavier dependency and
  opaque torn-write semantics; the framed append-only segment makes
  torn/corrupt states explicit and testable.
- Reinjecting ambiguous attempts with a fresh command id: rejected;
  it is exactly the duplicate-delivery failure the journal exists to
  prevent. Ambiguity holds as `in_doubt` for reconcile instead.

## Amendment — admission grant, pre-submit gate, Pool C2 (J-A1/J-A2)

Review against the approved shared contract (ADR-0036, C1/C2/R6) and
the S1 grant/permission split found three gaps, fixed here without
changing the journal format's ordering guarantees:

- **J-A1:** `AdmissionClient` returned only granted/denied/unknown,
  losing the grant, `injectPermission`, expiry and binding, with no
  fresh current-permission recheck before submit. Admission now
  returns the exact grant, retained in the journal; a pre-submit gate
  combines Pool recheck, local model/policy/process/thread/idle/
  integrity preflight and a fresh permission recheck (last awaited
  step), then re-validates expiry/freshness synchronously at gate
  exit. Invalidation or expiry during any await aborts before effect
  with zero submits. The submit route spends a one-shot
  `SubmitPermit` minted only from the durable `inject_started` record.
- **J-A2:** the Pool port was home-only (pre-C2). It now carries
  registrationId, both generations, purpose, expected ownership/scope
  and expected lease/fence; the expected lease is persisted in the
  attempt from the intent on, local/server projections are separate
  (server never sees `homeRef`/`homeIdentityLocal`/
  `providerThreadRef`), and the R6 lifecycle decision makes
  `external_owned` leases observe-only for the sidecar.
- **Recovery:** `classifyRecovery(null, unknown)` no longer returns
  `not_started`. A missing local attempt is `not_started` only with
  registered journal continuity plus an authoritative server
  outstanding=none; unknown anything holds.

Binding/registration fields adopt canonical contract names
(`providerKind`, `providerThreadRef`, both generations,
`accountHomeIdentity`); the slice was never deployed, so no journal
migration is owed. Wire contracts O1/O3/O4 remain open.
