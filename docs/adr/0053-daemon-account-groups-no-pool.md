# ADR-0053 — Daemon owns isolated account groups; Pool dependency removed

Status: accepted (Owner direction 2027-01-02; plan v0.7 Codex
APPROVED; slices A/B plus supervisor integration on
`feat/account-groups-no-pool`, base main `1b90667`;
renumbered 0052 -> 0053 because PR #135 uses 0052 for the
Windows child owner). This ADR
approves no merge, deploy, provisioning, account login, shadow,
real message or cutover by itself; each stays separately
approved and the legacy route stays main until cutover.
Plan: `docs/plans/local-node-account-groups-no-pool-v0.7.md`.

## Context

The owned-session daemon (plan v0.5, ADR-0049/0050) still
depended on the external Pool app for account selection: Pool
endpoint and credential reference, lease
acquire/activate/renew/release, lease token, Pool-issued
`profileHomes`, the `tkN` profile/launcher pairing rule, and
Pool's quota shape as the source of truth. That made the
daemon's availability and account model hostage to a separate
app, and one shared profile pool meant adding an account for
one project could affect another project's capacity and
configuration.

Owner direction 2027-01-02: the daemon drops the Pool
dependency and manages its own account groups, isolated per
project/Relay; adding an account to one group must not affect
another project group. Everything else in v0.5 stands: the
daemon spawns and owns the Codex session, registry,
journal/claim/ACK, approval broker, 25-second send grant,
artifact pinning, Windows bootstrap/Gate 3. Relay remains the
centre for queue, identity, claim, journal, ACK and audit; it
gains no account or quota logic.

Reuse principle (Owner, 2027-01-02): AgentWorkforce parts
already proven are taken as-is and not re-proven; only the
parts KANSO replaces or joins — account groups, quota probe,
reservation, claim/ACK/journal, Windows artifact/durability,
licence/closed boundaries — are reviewed and tested. Where an
upstream part is weak, closed, licence-blocked or mismatched
to KANSO, it is replaced decisively with the reason recorded
and only the replacement verified.

## Decision

- **Pool is removed from the daemon path.** No Pool endpoint,
  credential reference, lease, lease token, rejected-lease
  recovery, Pool-issued homes or Pool quota shape. Config
  schema v2 drops `pool`/`profileHomes` and adds
  `accountGroups`; a v1 config still carrying Pool is refused
  with migration guidance. There is no dual mode: one account
  selection mechanism only. Pool/watcher keep serving the
  legacy route until the separately approved cutover, after
  which the old route is dropped, not run in parallel
  indefinitely.
- **Account group isolation is hard.** An `AccountGroup` binds
  to one project/Relay recipient binding and owns its state
  root, registry, journal, config revision and lock. An
  account belongs to exactly one group and one `CODEX_HOME`
  inside that group's tree; no shared home, state, registry
  or journal across groups. Adding, disabling or removing an
  account in group A changes nothing in group B; a failed or
  quarantined group does not block other groups. Selection
  never borrows across groups: a group out of quota stops
  claiming and reports instead of spilling into another
  group. Moving an account between groups is explicit —
  retire the session, close the old registration, register
  afresh in the new group; never a silent move and never a
  copied or swapped `auth.json`.
- **Isolation keys are canonical home + provider identity,**
  not the daemon-minted accountId: the canonical home path
  (realpath, defeating symlink/junction/reparse/hardlink
  aliases on Windows) plus the provider account identity
  observed by the read-only probe (redacted/hashed in the
  registry, no secret stored). One canonical home and one
  provider identity belong to one account in one group on the
  machine; duplicate or aliased registration refuses
  fail-closed across accountIds, labels and groups. A changed
  login in a home quarantines the account until the Owner
  re-confirms it; identity is never updated silently. Daemon
  accounts are new homes with new logins — no home/auth
  import from Pool by default, one home has one owner at a
  time, and the daemon refuses a home owned by another
  system. The daemon stores no password and no secret text in
  config, registry, log or Relay; the Owner logs in
  interactively in the account's own home.
- **A local reservation replaces the Pool lease.** The
  contract maps one-to-one: lease acquire → exclusive
  reservation create (durable group-registry record with
  accountId, launchId, monotonic epoch, heartbeat; lock file
  created exclusively through the protected Windows
  boundary); activate → `thread_acknowledged` + `registered`;
  renew → epoch heartbeat; release → only after `verifyExit`
  proves the child exited; rejected-lease recovery →
  unresolved/quarantine plus the reconciliation barrier
  below. One account holds at most one active reservation.
  Launch states keep the v0.5 safety order:
  `spawn_intent -> account_reserved -> child_created ->
  thread_acknowledged -> registered -> active -> retiring ->
  closed`. Lost heartbeat, epoch mismatch or a mid-session
  disable stops new claims, fences the binding, settles
  honestly and retires. The 25-second send grant now binds to
  the reservation epoch instead of a Pool lease; post-spawn
  revocation inside the grant window remains the accepted
  unobservable residual, not instant revocation. Crash
  recovery reconciles registry, reservation and creation
  receipt before any new spawn: no adopting foreign children,
  no double spawn, no silent rebind, no inherited
  registration or credential.
- **Rotation never moves an unsettled attempt.** A binding or
  attempt not yet settled belongs to the old launch/account;
  rotating accounts opens a new launch for new work only. An
  in-doubt/unresolved attempt is never replayed on the
  replacement account and inherits no thread, registration or
  grant. Before the binding claims new work on a replacement
  account, the registry must prove the old attempt settled
  (matching ACK/receipt) or explicitly quarantined with an
  Owner/Hanah-approved conditional route handoff recording
  old/new epoch, old/new launch, reason and approver. Until
  the barrier passes the binding stops claiming, the old
  account stays quarantined, and other accounts serve other
  bindings only.
- **Quota is probed by the daemon itself.** AgentWorkforce's
  open core has no usage-based account selection layer, so
  the probe is the one justified self-built part: nothing
  upstream provides it and Pool no longer does. The probe is
  read-only `account/rateLimits/read` on the account's own
  home at the Windows-qualified provider pin, under the
  account's exclusive reservation/probe lock (one home owner
  at a time; an active session is read through the
  supervisor's owned connection or after retire), opens no
  turn, and has a finite deadline. Parsing is fail-closed:
  missing window, duration mismatch, unknown shape, stale or
  exhausted all refuse. Snapshots carry the real probe time;
  freshness cap is 600 seconds with at most 5 seconds future
  skew, re-checked before claim and immediately before the
  final frame; expiry mid-flight means no frame is sent and
  the attempt is proven-not-submitted if not yet forwarded.
  Unknown, stale or exhausted quota never claims; there is
  no default-available and no fake quota. Selection filters
  ready, logged-in, fresh-quota, unheld accounts in the
  binding's own group, ordered by remaining quota descending,
  ties to the least recently used.
- **Slice boundary keeps claimability locked until the probe
  is real.** Slice A (config v2, group/account registry,
  selection, reservation, heartbeat, Pool adapter and Pool
  tests removed) ships with the ready/claim path hard-locked
  `claimable=false`. Slice B (quota probe, account CLI,
  canonical identity check) must pass Windows qualification
  before claimable opens — then shadow, then one real
  message, then cutover, each separately approved.
- **Shadow is observation only.** A shadow run observes and
  reports; it does not claim, does not submit and does not
  ACK. Shadow evidence never upgrades claimability by itself
  and never substitutes for the one-real-message step.
- **Supervisor integration is reservation-shaped.** The
  supervisor grant validation names accountId/groupId/epoch/
  home (no `tkN` profile, no launcher pair); the launch
  record resolves the selected account's home from the
  declared `accountGroups`, records `account_reserved` with
  the durable registry epoch, marks child-created in the
  reservation before resume, and releases only with the
  settlement verified-exit proof (or explicit no-child
  proof). The default quota probe is the real
  `probeAccountQuota` over the app-server probe connection
  (probe lock is the reservation lock file; an active
  session is read over the supervisor-owned connection),
  with `qualified=false` hard until Windows qualification,
  so production claimable stays locked. The account CLI is
  wired at the entrypoint (`group`/`account` commands,
  redacted `account status`) over config v2: commits
  re-validate the whole operator config and publish
  atomically through the protected-path guard (operator
  config must be owner-only); a committed-config manifest
  is never edited by the CLI.
- **Composition port shape is retained deliberately.**
  `poolLeaseRef`/`expectedPoolLeaseRef`, `composition.pool`
  and `poolLeaseRequirement` are persisted in the durable
  journal, submit permits and registration cache of the
  shared local-daemon package (and the legacy launcher path
  still supplies a real external Pool authority under the
  same port). Renaming them is a journal/config migration
  with recovery compatibility, not a rename, so this change
  keeps the shape and puts reservation values in it
  (reservationId, reservation epoch); internal wiring names
  (`reservationAuthority`) already say what it is. A future
  journal-version bump may rename them with migration.

## Consequences

- The daemon no longer needs the Pool app running, its
  endpoint, or its credential to select an account; account
  capacity is partitioned per project/Relay by construction,
  and one project's account changes cannot perturb another's.
- KANSO now owns account lifecycle code Pool used to own:
  group/account registry, reservation, selection, login-state
  and quota probing, and their Windows qualification (two
  real groups, real logins, rotation on exhaustion, crash
  mid-reservation). That surface is exactly the part reviewed
  and tested; proven AgentWorkforce parts are reused as-is
  under their licence rather than re-proven.
- Fail-closed defaults are unchanged or stricter: unknown
  quota, aliased home/identity, unsettled attempt and
  unqualified artifact all refuse claim; Slice A cannot claim
  at all. Delivery remains at-least-once with idempotent
  processing; no exactly-once claim is made.
- Existing Pool profiles are not migrated automatically.
  Accounts are re-created as daemon homes and logged in by
  the Owner per group, which is deliberate: it keeps one
  owner per home and avoids credential inheritance.
- ES-21 line ceilings count hand-written source under
  `apps/`/`packages/`/`scripts/`; Markdown docs (this ADR,
  the plan, the changelog) are outside the ceilings and are
  reviewed for clarity instead.

- Round-3 amendment: canonical-home/provider-identity
  uniqueness and recipient-binding ownership are machine-scoped
  per OS user, claimed in a durable catalog derived from the
  user profile — never from config or stateRoot — so disjoint
  configs on one machine cannot register the same provider
  identity, and one binding has exactly one live launch owner
  until verified release, settlement, or an approved
  conditional handoff. The catalog records only hashed identity
  and ownership facts; it never scans unrelated homes or auth
  files, and it does not change `claimable`/`qualified`.

## Alternatives considered

- Keep Pool as the daemon's account source: rejected by
  Owner direction — external dependency, shared profile pool
  across projects, and Pool's quota shape as a second source
  of truth beside Relay.
- One global daemon account pool without groups: simpler,
  but reintroduces cross-project interference the Owner
  explicitly ruled out; a group boundary is the isolation
  unit, not a label.
- Dual mode (Pool lease or local reservation by config):
  rejected — two selection mechanisms double the claim-gate
  surface and invite silent fallback; v1 configs refuse with
  migration guidance instead.
- Import Pool homes/auth into daemon groups: rejected as the
  default — credential inheritance and two owners for one
  home; fresh homes with Owner login keep ownership provable.
- Fake or default-available quota so Slice A can claim before
  the probe exists: rejected — claimability stays locked
  until Slice B's real probe is qualified on Windows.
