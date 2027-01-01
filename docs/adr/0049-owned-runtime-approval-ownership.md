# ADR-0049 — Owned runtime / approval ownership (module map)

Status: proposed for Codex review (local-node runtime plan v0.5,
Owner direction 2027-01-01: the daemon owns the session from
spawn, Relay stays the authority for identity/generations).
This ADR records the ownership map the v0.5 implementation must
satisfy. The staged setup -> owned launch -> registration ->
journal/config commit -> preflight -> active path is wired in
the entrypoint (`ownedRuntime` config) with simulated
integration coverage, but it is not qualified: the native
Windows child adapter, Pool lease endpoint, registration grant,
rollout reader and Windows durability binding still fail
closed by default, so nothing here is live-claimable, merged
or deployed, and the legacy route stays main. No merge,
deploy, provisioning, dry-run, real message or cutover in
this slice.

## Context

Plan v0.5 moves session ownership into the local-node daemon:
one supervisor spawns the provider child, holds the single
provider connection, and that one connection is anchor,
delivery channel and approval channel. ADR-0048 covers only
the server half (registration `launchId` idempotency). Without
a written module map, the new runtime/approval code drifts into
a second delivery engine beside the existing
admission/permit/journal/receipt machinery (the PR #133 review
found exactly that risk). This ADR fixes who owns what; the
root `ARCHITECTURE.md` module map (§2) carries the daemon
rows in the same change that wired them.

## Decision — ownership map

| Owner | Owns | Never owns |
|---|---|---|
| Relay API `delivery` module (`apps/api/src/delivery`) | Nodes, registrations (incl. `launchId` idempotency, ADR-0048), server-minted `sessionGeneration`/`registrationGeneration`, route ownership/cutover, admission grants, evidence settlement, `in_doubt` holds, reconcile/redeliver | Provider process/connection, Pool lease, local journal files, approval decisions |
| Daemon supervisor (`apps/local-node-daemon/src/runtime/supervisor.mjs`) | The owned child process and its single provider connection from spawn to verified exit; lifecycle state machine; single-supervisor registry/lock and restart reconciliation; Pool lease acquire/activate/corroborate/renew/quiesce/release; the one claim gate (no in-flight/unresolved binding, live owned child, loaded thread, fresh lease/quota, finalized binding) | Server generations or registration truth (stores the ADR-0048 receipt verbatim), a second delivery/admission engine, approval policy |
| Approval broker (`runtime/approval-broker.mjs`) | Provider approval requests arriving on the supervisor's one connection: buffering pre-response requests, single-use journaled decision references bound to exact connection/launch/thread/turn/request, method-specific response encoding, expiry/refusal | Auto-approval or session-wide policy widening; deciding without an authenticated authorized human on the decision surface; acting on a reference after its turn ended |
| Existing daemon delivery composition (`composition/`, `relay/`, journal) | Claimed-attempt admission, final inject permission/one-shot permit at actual frame write, journal intent/outcome, canonical evidence/receipt settlement, ACK | Raw turn submission outside that path — the supervisor submits only through it, never around it |
| Provision (`provision/`) | Machine setup only: idempotent/resumable install-time state | Runtime config, registration-bound journal, launch/claim state |
| Status (`status/`, `runtime/status-view.mjs`) | Read-only redacted reporting of supervisor/registry/lease state | Any mutation, readiness claim beyond what the wired path proves |

Rules that follow from the map:

- **One connection, one owner.** Delivery submission and
  approval servicing share the supervisor's connection; no
  second provider connection may be opened for either.
- **No alternate delivery engine.** A turn is submitted only
  for an exact claimed attempt/binding through the existing
  admission/permit/journal/receipt path, with the deadline
  enforced at the actual frame write. `submitted` is reported
  only on authoritative same-message receipt validation.
- **Approvals are human decisions.** The broker surfaces and
  journals asks; only an authenticated authorized human
  decision, bound to the exact live reference, writes a
  response. No auto-approve, no caller-supplied
  `authenticated=true` flag as the decision surface.
- **Fail closed until qualified.** Unwired adapters, missing
  protected-path/ACL/durability qualification, unverified
  child exit, ambiguous lease release or unresolved
  uncertainty all keep the runtime unclaimable and persist a
  reconciliation state; terminal states never hide a
  possibly-live child or an unsettled lease.
- **Server stays authority.** `launchId` orders local launches
  only; identity, generations, route epoch and admission
  rights are Relay's (ADR-0048, ADR-0035).

## Pool lease contract (PR #133 findings 1/5/6)

The daemon is a consumer of the real Kanso Pool API
(ADR-0021, `apps/orca-wake/src/pool-client.mjs`), normalized
in `owned-runtime/pool-lease-client.mjs`:
`POST /api/v1/leases/acquire` (`consumerId`, UUID
`requestId`, `purpose`, `excludeProfiles`, `ttlSeconds`),
`POST /api/v1/leases/:id/activate` (`leaseToken`,
`terminalRef`), `/renew`, `/release` (bounded `outcome`) and
`/fail` (bounded `failureCode`). Pool chooses the
profile/launcher pair (`tkN`/`N`); the daemon binding
(agent/account/home/launch) is never sent to Pool and Pool
echoes neither binding nor a fencing epoch, so none is
required or trusted. The fencing identity downstream is
`(leaseId, epoch)` with `epoch` a daemon-local generation
labelled `epochSource: "local"`; `leaseId` is Pool-unique
per lease. A configured expected profile is checked against
the returned profile and a mismatch is never launched.

Pool has no quiesce endpoint. Quiesce is local: claims stop
in `LeaseOwnership`, in-flight renewal settles, then release
runs after verified child exit. No `/pool/lease/*` or
quiesce wire call exists.

Ownership receipt comes before validation: an invalid or
mismatched grant is settled by releasing that exact lease
or retained unhealthy for unresolved settlement. A lost
acquire response is ambiguous ownership, reconciled by
bounded replay of the same `requestId` (Pool idempotency)
and then background reconciliation on that `requestId`; a
materialized lease is released, never launched. Definitive
refusals (`no_eligible_profile`, auth, unconfigured) do not
replay.

Quota is an observation, not a carried-forward value, and
the real Pool contract is profile status, not a percent:
lease responses carry no quota percent. After every
acquire/activate/renew the daemon refreshes Pool
(`POST /api/v1/refresh`) and inspects the leased profile
(`GET /api/v1/profiles/:profile`, the orca-wake contract in
ADR-0021); the observed status — `available`,
`quota_exhausted` or `auth_required`, with a leased profile
reported `in_use` counting as available only for this exact
lease in reserved/active phase — is stamped with its
observed time and a bounded validity window on the renew
cadence (future-skew-checked). A percent Pool actually
sends is an additional condition only: absent percent never
blocks an available status, present invalid or zero percent
blocks, and no percent is synthesized from status.
Unknown/stale status, `quota_exhausted` and `auth_required`
refuse at claim time and at the final gate, with authority
validity capped by observation freshness; a failed
observation clears the previous positive value to unknown.
The supervisor record's `profileId` is the profile Pool
chose (lease snapshot), never the requested expectation,
and an ambiguous acquire without a receipt persists
`unresolvedAcquire` in settlement: the record cannot close
as a clean `failed` before reconciliation proves no lease
was created or releases the materialized one. Exact
`consumerId`/`purpose` acceptance by the live Pool remains
a Windows qualification item, as in ADR-0021.

## Consequences

- Reviews can point at any cross-owner write (e.g. supervisor
  minting generations, broker deciding, raw `turnStart`
  bypassing admission) as a violation of this map.
- The CHANGELOG and runtime descriptions must state the
  fail-closed defaults plainly; Windows qualification,
  shadow, one real message and cutover remain separately
  approved gates.
- `ARCHITECTURE.md` §2 and `docs/api/rest.md` §5.9 are updated
  in this same change so the normative map and the code
  change together.
