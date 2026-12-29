# ADR-0036 — Local Node shared contract (pure types/schema/fixtures)

- Status: Proposed (2026-12-29, parallel Local Node slice on main
  `97ed078`; merging this change is the acceptance record). Sources:
  S1 admission/evidence spec, sidecar journal spec and Codex B
  wrapper spec, all 2026-12-29, over plan v0.3. No merge or deploy
  is implied by this change alone.

## Context

Three Local Node slices proceed in parallel — server admission /
evidence (S1), sidecar journal/settlement, and the Codex B wrapper
interface. Each is correct against its own spec, but they already
diverge on vocabulary, and the first draft of this contract made
it worse by collapsing distinct things into one name (Codex review
C1/C2/R6, 2026-12-29): `registrationGeneration` (local static
registration generation) and `sessionGeneration` (server
target-session generation) are two counters in two scopes
(appendix §2.2), not one; `homeIdentityLocal` (local-only) and
`accountHomeIdentity` (opaque, server-safe) are two identities, not
one; a bare `leaseId` means the server claim lease in one slice and
the Pool account lease in another; a Pool `ok` verdict was accepted
on home + expiry without binding current ownership/fencing; and a
session Pool lease had no renew duty past attempt settled/ACK.
Left alone, integration would translate names silently and could
equate two different counters, identities or leases — exactly the
class of mistake the admission contract exists to prevent.

## Decision

One pure contract module in `@kanso-relay/shared`
(`local-node-contract.ts`, `local-node-contract-validation.ts`,
`local-node-contract.schema.json`, shared fixtures) fixes the
vocabulary under seven requirements:

1. **R1 IDs** — canonical ID names, each with a declared minter
   (server vs node). Producer-minted `commandId`/`evidenceId` are
   the retry keys and are reused verbatim; server IDs are UUIDs.
2. **R2 Enums** — the three independent axes (queue lifecycle,
   delivery evidence, disposition facts), presence levels, evidence
   kinds, side-effect classes, provider/route kinds, route modes
   and the S1 §9.3 error codes, as const arrays with derived types.
3. **R3 Binding (C1)** — delivery-owner, registration and receipt
   binding shapes. The owner binding is immutable once granted and
   binds BOTH `registrationGeneration` and `sessionGeneration` as
   branded, non-substitutable types; a mismatch in either is stale
   (`stale_registration_generation` / `stale_session_generation`).
   The local registration binding carries `registrationGeneration`
   and `homeIdentityLocal` only; server-safe bindings carry only the
   opaque `accountHomeIdentity`, and `homeIdentityLocal`/`homeRef`
   are rejected as unknown fields there. Neither generation nor
   home identity is an alias of the other; the ambiguous bare
   `generation`/`homeIdentity`/`leaseId` are listed as non-aliases.
   A pure mismatch listing compares receipt to binding, both
   generations and account home identity included.
4. **R4 Actor** — actor kinds and the attestation capability
   matrix as data: node attests for its own registrations and
   never ACKs; agent ACKs and never self-admits; operator
   reconciles/redelivers/revokes; observer reads redacted only.
5. **R5 Pool mapping (C2)** — Pool lease requirement/check/result
   shapes in `local-node-pool-contract.ts` and the fail-closed
   verdict vocabulary (`ok` / `denied` / `unknown` / `stale`). An
   `ok` result must carry ownership, lease scope, `poolLeaseRef`
   and `fencingEpoch`, bound to the exact registration, both
   generations, recipient and home; the verdict compares all of it
   against the caller's expected current lease, which a `recheck`
   must name. A `pre_intent` check with no lease yet only
   establishes candidate ownership to fsync into the intent; only a
   matching `recheck` may proceed toward inject. `claimLeaseId`
   and `poolLeaseRef` are named separately; `routeEpoch` and Pool
   `fencingEpoch` likewise.
6. **R6 Session lease lifecycle** — a `session_processing` lease is
   renewed for the whole time the session/process is active;
   attempt settled and ACK neither end the renew duty nor trigger
   release. `sidecar_owned`: the sidecar acquired the lease and
   renews/releases it. `external_owned`: the external owner renews
   and releases it and the sidecar only observes, never renewing or
   releasing a lease it does not own. Ownership changes hands only
   through a handover receipt with a higher fencing epoch; a
   session lease is released only against a stop receipt matching
   lease, fencing and owner once the session is inactive, and
   without a receipt the decision holds for reconcile.
   `inject_only` leases still end with the attempt.
7. **Schema/fixtures** — a JSON Schema, pure validators that
   reject unknown fields (so credentials, account lists and
   absolute paths cannot be smuggled through a binding), and one
   simulated fixture corpus that both validators and schema must
   agree on.

This slice is data only. It implements no admission decision, no
evidence projection, no inject path, no journal write and no Pool
call, and it wires nothing into the API, daemon or wrapper. The
owning slices enforce the contract; integration adopts these names
explicitly when the parallel branches are combined.

## Consequences

- Integration of the three parallel slices gets one translation
  table instead of three private vocabularies, and the two-lease
  confusion is closed at the type level.
- Open points stay open: the Pool wire API (check vs acquire,
  journal spec O3), renew cadence/TTL and fencing transport are
  named but not invented; provider-exact receipt definitions and
  evidence retention remain with their slices. The lifecycle
  decision is pure: the sidecar slice owns the renew timer, Pool
  calls and receipt persistence.
- ADR number note: the three parallel slices each drafted an
  ADR-0035 on their own branches; this contract takes 0036 and the
  collision among the 0035 drafts must be resolved when those
  branches are combined, before any of them merges.

## Alternatives considered

- **Let integration rename fields ad hoc** — rejected: silent
  translation is how `leaseId` would come to mean two leases in
  one binding.
- **Put the contract in the daemon package** — rejected: the
  server slice needs the same vocabulary, and `packages/shared`
  is already the no-secrets, no-DB home for shared types.
- **Enforce the actor matrix here** — rejected: enforcement needs
  authenticated identity and server state; a pure package must not
  pretend to authorize.
