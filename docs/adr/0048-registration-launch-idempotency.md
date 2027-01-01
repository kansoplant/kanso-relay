# ADR-0048 — Registration launchId idempotency (scoped server delta)

Status: proposed for Codex review (local-node runtime plan v0.5
§3, Owner direction 2027-01-01: the daemon owns the session from
spawn, Relay stays the authority for identity/generations. This
is the server delta only; the daemon half is a separate change.
No merge, deploy, provisioning, dry-run, real message or cutover
in this slice.)

## Context

The local-node daemon mints a local `launchId` (UUID) per launch
and registers the provider-confirmed session with
`POST /delivery-registrations` (AdminGuard). Relay mints the
authoritative `sessionGeneration`/`registrationGeneration` and
returns them in the receipt; the daemon stores those returned
values verbatim. Before this delta `createRegistration` read no
launchId and inserted a fresh row per request, so replaying the
POST after a crash-after-commit or a lost response would mint a
second registration, supersede the first and hold its admitted
attempts — the daemon could never safely retry an ambiguous
registration POST. Plan v0.5 §3 scopes the fix as one audited
API/persistence delta: durable launchId uniqueness scoped
tenant+node+recipient, identical replay returns the original
receipt, changed payload conflicts, transactional concurrency,
expand-only reversible migration.

## Decision

- **Contract (additive).** `POST /delivery-registrations` accepts
  an optional `launchId` (UUID, case-insensitive, normalised to
  lowercase; malformed is `422 VALIDATION_ERROR` with
  `details.field = "launchId"`). The receipt gains `launchId`
  (echoed, or `null` for a legacy request) and
  `idempotentReplay` (boolean); every pre-existing receipt field
  is unchanged and both fresh create and identical replay answer
  `201`, so the daemon distinguishes them by the flag, not the
  status code. Requests without a launchId keep the legacy
  behaviour exactly: a fresh row per request.
- **Persistence (expand-only).** One migration
  (`20270101120000-RegistrationLaunchIdempotency`) adds nullable
  `launch_id` (uuid) and `registration_request_hash` (char(64))
  to `delivery_registrations`, a CHECK that they are set together
  — `(launch_id IS NULL AND registration_request_hash IS NULL) OR
  (launch_id IS NOT NULL AND registration_request_hash IS NOT NULL
  AND registration_request_hash ~ '^[0-9a-f]{64}$')`; the explicit
  hash `IS NOT NULL` is load-bearing because a PostgreSQL CHECK
  accepts UNKNOWN and `NULL ~ regex` is NULL, so the regex alone
  would admit a launch_id with a NULL hash (PR #133 finding 12).
  The entity `@Check` carries the identical expression. Also the
  partial unique index
  `UQ_delivery_registrations_launch_scope` on
  `(tenant_id, node_id, recipient_agent_id, launch_id) WHERE
  launch_id IS NOT NULL`. Legacy rows stay NULL in both columns;
  nothing is backfilled and no existing column changes meaning.
  `down` drops index/constraint/columns only — launchId facts are
  lost on revert, so revert only before any launchId traffic.
- **Payload identity.** `registration_request_hash` is the
  canonical hash `sha256(JSON ["kanso-registration-request-v1",
  providerKind, sha256(providerSessionRef),
  sha256(providerThreadRef)|null, sha256(accountHomeIdentity)])`.
  Tenant/node/recipient are the uniqueness scope, so they are not
  in the hash: the same launchId under a different scope is a
  different registration, while any payload change inside the
  scope (including providerKind, or dropping providerThreadRef)
  is a conflict. Only hashes of the opaque refs are stored, as
  before.
- **Replay semantics.** Inside one transaction the create path
  first takes a per-(tenant, node, recipient) advisory
  transaction lock, then looks the launchId up in scope. Found
  with an identical hash: return the original receipt — same
  `registrationId`, `sessionGeneration` and
  `registrationGeneration`, `idempotentReplay: true` — with
  `status` read from the row's current state, so replaying a
  launch that has since been superseded/revoked reports that
  instead of resurrecting it. A replay never supersedes, holds
  attempts or mints generations. Found with a different hash:
  `409 registration_conflict` with
  `details {launchId, registrationId}` and no write. Not found:
  the existing create path (node/recipient validation, supersede
  previous active, mint next generation) storing launchId + hash
  on the new row.
- **Concurrency.** The advisory lock serialises registration
  creation per scope, so concurrent identical requests settle to
  one row and one receipt (exactly one `idempotentReplay:
  false`), concurrent same-launchId/different-payload requests
  settle to one `201` and one `409 registration_conflict`, and
  generation minting/supersede cannot interleave inside a scope.
  The partial unique index is the durable backstop: a unique
  violation on it (a writer outside this path) is caught, the
  committed row re-read, and the request settled as replay or
  conflict instead of surfacing a raw database error.
- **Audit.** Fresh create keeps `delivery.registration_create`
  (metadata gains `launchId`, `idempotentReplay: false`);
  identical replay writes `delivery.registration_replay`;
  changed-payload replay writes `delivery.registration_conflict`.
  Metadata is ids/generation/launchId only — no raw refs, as
  before.
- **Layering (ES-21/ES-22).** The controller is unchanged
  (reception only). Creation logic moves from
  `DeliveryProvisioningService` (309 lines, service ceiling 350)
  to `delivery-registration-create.ts`, one responsibility:
  parse/hash/receipt/create/replay-settle for registrations.

## Consequences

- The daemon may safely retry an ambiguous registration POST
  with the same launchId and payload and will reconcile to the
  original registration and server generations; a changed
  payload is a definite `409`, never a silent second
  registration. Until this delta is deployed, the plan's rule
  stands: no retry of an ambiguous registration POST.
- Generations stay server-minted; `launchId` orders local
  launches only and is never presented as a generation.
- Replay does not re-check node-active/recipient state: returning
  a receipt grants no rights (admission still checks
  registration status, generation, route epoch and lease), and a
  replay after node revoke still reconciles the daemon's record
  instead of leaving it ambiguous. Scope lookup is tenant-bound,
  so another tenant's launchId is invisible and falls through to
  the existing not-found path.
- The advisory lock serialises all registration creates for one
  (tenant, node, recipient) scope, including legacy ones; this is
  a low-volume admin operation and it also closes the pre-existing
  generation-minting race inside a scope.
- Reverting the migration after launchId traffic loses the
  idempotency facts; a later replay would mint a fresh
  registration. Revert is therefore a pre-traffic operation only.

## Alternatives considered

- **Separate idempotency table** (launchId → registrationId +
  request hash): rejected — the registration row already is the
  receipt, and a second table adds a join and a second writer for
  the same fact. Columns on the row keep receipt and idempotency
  record atomic in one insert.
- **Unique launchId globally** (unscoped): rejected — plan v0.5
  §3 scopes uniqueness to tenant+node+recipient; a daemon may
  legitimately present the same local launch counter space on
  another node/recipient, and global uniqueness would leak
  cross-scope existence through conflicts.
- **200 for replay vs 201 for create**: rejected — the receipt is
  the same resource either way and `idempotentReplay` already
  distinguishes them without controller response plumbing.
- **Returning the receipt with its original `active` status**:
  rejected — it would tell the daemon a superseded/revoked
  registration is claimable. Current status is the honest
  receipt; registrationId and generations are the original ones.
- **Client-side-only dedupe in the daemon**: rejected — after a
  lost response the daemon cannot know whether the server
  committed; only the server can settle that, which is the whole
  point of the delta.
