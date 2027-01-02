# Changelog

All notable changes to KANSO Relay are documented here. Format follows
Keep a Changelog; versioning is `vMAJOR.MINOR.PATCH` with milestone
pre-releases (`-M1`, `-M2`, …) until MVP.

## [Unreleased]

### Fixed (Windows namespace persistence — Gate 3 mechanism)

- The native helper now flushes the name binding itself:
  publication is `MoveFileExW(MOVEFILE_REPLACE_EXISTING |
  MOVEFILE_WRITE_THROUGH)` plus `FlushFileBuffers` on the
  parent directory, and protected creation/deletion flush
  their parent the same way (ADR-0054). The claim stays off
  until Gate 3 qualification on the exact machine scope is
  recorded as the new `namespaceQualified` helper pin
  (default false); only then does the Windows binding report
  `namespacePersistence: "qualified"` and the path guard
  become claimable. Post-mutation failures now report
  `provenNotSubmitted: false` (unknown outcome) instead of
  claiming non-submission, and the quota-probe unresolved
  receipt/home lock publish through the protected guard
  instead of plain rename/O_EXCL on Windows. Daemon remains
  `qualified=false`/`claimable=false`; legacy stays main.
  Account-home creation through the guard is now exclusive
  (`createExclusiveDir`, EEXIST refused, never adopted) with
  rollback limited by identity to the directory actually
  created; the native `windows`/`imp` modules are split
  under the ES-21 400-line ceiling. Ownership continuity
  is fenced by a random-token file planted in the created
  home before pathname verification: a home swapped in
  during verify or rollback fails the fence, is never
  adopted, and is preserved whole instead of being
  recursively deleted.

### Changed (daemon account groups, no Pool — in progress)

- Owner direction 2027-01-02, plan v0.7 Codex APPROVED: the
  local-node daemon drops the Pool dependency (endpoint,
  credential, lease, Pool-issued homes/quota) and manages its
  own account groups isolated per project/Relay — adding an
  account to one group does not affect another group, and
  selection never borrows across groups. A durable local
  reservation (epoch + heartbeat, released only after verified
  child exit) replaces the Pool lease; isolation keys are the
  canonical home path plus observed provider identity, and an
  unsettled/in-doubt attempt never moves to a replacement
  account. Quota is probed by the daemon itself (read-only
  `account/rateLimits/read`, 600s freshness cap, fail-closed)
  because AgentWorkforce's open core has no usage-based account
  selection and Pool no longer provides it; proven
  AgentWorkforce parts are reused as-is. Slice A (config v2,
  registry/selection/reservation, Pool adapter removed) keeps
  claimability hard-locked `claimable=false` until Slice B
  (quota probe, account CLI, canonical identity) passes Windows
  qualification; shadow, when approved, is observation only —
  no claim, no submit, no ACK. Supervisor integration:
  reservation grant (accountId/groupId/epoch/home, no tkN),
  child-created mark before resume, release only on
  verified-exit proof, default quota probe wired with
  qualified=false (production claimable still locked),
  group/account CLI at the entrypoint over config v2.
  Probe ownership: an unverified probe child keeps its
  home lock with a durable unresolved receipt and the
  account quarantines until that exact child's exit is
  verified; a fresh exact-binding quota verdict (null
  blocker) passes authority, unknown still refuses.
  Concurrency boundary: registry mutations and CLI commits
  are durable-lock read-modify-publish transactions at the
  latest revision (duplicate canonical home / provider
  identity refused atomically, parallel commits/reservations
  never overwrite each other), and load reconciles only
  proven-dead reservation owners.
  Composition journal field names (poolLeaseRef et al.) are
  retained as a persisted-shape migration decision. ADR:
  `docs/adr/0053-daemon-account-groups-no-pool.md`. Plan:
  `docs/plans/local-node-account-groups-no-pool-v0.7.md`.
  Slice C fixes: delivery uncertainty is connected to the
  durable binding barrier before release/close (child exit
  releases process ownership only; replacement claimable
  only after exact canonical reconciliation or conditional
  handoff, §9.1); CLI disable revisions are consumed by the
  running runtime at claim/final-frame/heartbeat/approval
  gates with fence+retire (bounded post-spawn residual:
  next-gate detection, forwarded frames not recalled); the
  selected account's canonical/native home identity and
  account-home/reference facts are resolved before
  registration and carried through acknowledgment,
  registration, cache, final config and gates — home B is
  never paired with identity A.
  Round-3 review fixes: canonical-home/provider-identity
  uniqueness and recipient-binding ownership are machine-scoped
  per OS user through a durable catalog derived from the user
  profile (never from config/stateRoot), so disjoint configs
  cannot register the same provider identity and two accounts
  cannot both reserve/ready one binding (`binding_reserved`);
  catalog ownership is the whole tuple (canonical stateRoot +
  binding + account/group + fixed home/provider), so a copied
  config under a different/nested stateRoot or changed binding
  refuses `duplicate_home`/`duplicate_provider_identity`/
  `duplicate_membership` at record/select/reserve/readiness
  while the exact owner refreshes;
  production composition in-doubt outcomes raise the durable
  binding barrier before release/close, handoff approval scope
  is an exact bijection, ambiguous probe-child creation keeps
  its lock/quarantine, and an unreadable lock owner is never
  displaced by age alone. Round-4 fix (P1-R3-1): delivery
  ownership is a durable machine-catalog hold separate from
  process ownership — verified child exit deletes only the
  process claim, an in-doubt binding stays unreservable by
  disjoint configs until exact canonical settlement (an exact
  same-registry handoff may supersede the hold for its named
  replacement), and catalog pruning by reservation absence,
  owner death or grace never erases the hold. Round-5 fix
  (P2-R4-1): barrier-to-hold backfill reads the latest group
  state and raises the hold inside the group mutation lock,
  serializing with canonical settlement, so a stale loader
  snapshot cannot resurrect a settled attempt's hold.
  In progress on `feat/account-groups-no-pool`; not merged,
  deployed, provisioned or cut over by this entry, and the
  legacy route stays main.

### Added (Windows suspended-child owner)

- Production child-adapter artifact sources now exist: the
  self-contained entry `native/child-adapter/adapter.mjs` and a
  long-lived `childSpawn` op in `kanso-native-helper` that
  creates the owned child suspended inside a kill-on-close Job
  Object, verifies assignment before reporting the creation
  receipt, and proves tree exit as leader-exited plus job-empty
  (ADR-0052). Helper `describe` op list gains `childSpawn` on
  both sides of the handshake. Nothing is qualified yet: the
  artifact still needs the real-Windows qualification matrix
  before any config pin may set `qualified: true`, and the
  daemon still does not claim. Review round: job membership
  is atomic with creation (`PROC_THREAD_ATTRIBUTE_JOB_LIST`,
  no assign-after-create window), the helper spawn grant is
  a narrow OS-start env with cwd pinned to the artifact root
  (daemon env/cwd never inherit), proven tree exit is kept
  as immutable evidence for settlement retries, and pipe
  backpressure no longer reads as a closed helper stdin.

### Added (Windows production bootstrap)

- Production CLI now resolves the qualified Windows native
  boundary (inspector, protected-create, durability) from config
  helper pins instead of dead-ending on empty dependencies:
  owned `run`/`run-once`, `provision --setup` (spec gains
  optional `helper.qualified`/`helper.codexHome` pins) and
  `status` verify helper digest before execution, require an
  observed matching `describe`, and fail closed with named
  blockers otherwise. Claimability still refuses while namespace
  persistence is unqualified (Gate 3); no config flag upgrades it.

### Added (Local Node Runtime v0.5, owned-session daemon)

- Owned-session daemon wired through the production path: with an
  `ownedRuntime` config, `run`/`run-once` stage setup verification
  -> owned launch (lifetime lock, prior-launch reconciliation,
  lease acquire/activate/renew/quiesce/release, suspended child,
  one thread) -> bounded-grant registration -> journal/config
  manifest commit -> full preflight -> active only on claimable
  finalization. Delivery goes through the existing composition/
  sidecar/permit/journal/receipt/ACK path over the retained
  connection with an actual frame-write gate (25s grant cap,
  `Ok(false)` proven-not-submitted, persisted `in_doubt` block);
  single-connection approval broker with single-use journaled
  references and method-specific encoding. Committed config is
  consumed through its manifest pointer. `provision` (machine
  setup only, idempotent/resumable) and read-only redacted
  `status` added; preflight read-only outcome
  `outstanding_check_write_not_approved` is expected, not PASS.
  Windows registry/config/journal publication and consumption
  require the qualified native inspector/ACL/durability binding
  and refuse claimability without it. Still fail-closed by
  default: native Windows suspended-child adapter, Pool lease
  endpoint, registration grant, rollout reader and Windows
  durability qualification are not yet wired to qualified
  production artifacts, so no live claim is made. Ownership map:
  `docs/adr/0049-owned-runtime-approval-ownership.md`.
  Plan: `docs/plans/local-node-runtime-workforce-design-v0.5.md`.
  Not merged/deployed/live by this entry; Windows qualification,
  shadow, one real message and cutover remain separately approved.
  PR #133 review rework (12 findings, two rounds, integration
  wiring completed in round 2): production wiring now passes the
  configured full provider policy + version pin to the retained
  connection and the digest-pinned `childAdapter` artifact
  (`{path, sha256, qualified}` config, strict schema) to the
  default child adapter, which still fails closed until the
  artifact is recorded qualified and its describe handshake is
  observed. Pool quota follows the real profile-status contract
  (`POST /api/v1/refresh` + `GET /api/v1/profiles/:profile` after
  acquire/activate/renew; `available` primary, any percent Pool
  sends additional only, unknown/stale/`quota_exhausted`/
  `auth_required` block claim and the final gate). The launch
  record stores the Pool-chosen profile, an ambiguous acquire
  persists `unresolvedAcquire` and cannot settle as a clean
  failure before reconciliation, and the lifecycle journal
  appends through the guarded durability boundary on Windows
  (handle-based append/flush, never a plain fs append). Still
  simulated coverage only: not live, not Windows-qualified, not
  merged or deployed by this entry. Narrow contract slice after
  the second PR #133 review (7 findings): Pool quota
  stale/unknown/exhausted can never become available, lease
  identity is checked on renew/activate, the Pool-chosen
  profile/launcher pair is validated strictly and bound to its
  configured account home before spawn, and a rejected lease
  whose release fails persists a durable ownership receipt for
  restart reconciliation. `thread/start` sends the provider
  wire sandbox enum (kebab-case) while effective-facts
  validation stays strict. A qualified child adapter now pins
  the whole artifact tree via a config manifest (every file
  digest-verified, extra/missing files refused), not only the
  entry file. Windows lock/recovery-slot/registry creation
  goes through the protected-create boundary or fails closed,
  and the Windows test fixtures simulate that boundary instead
  of relaxing production guards. Third PR #133 review round
  (findings 1-2): the Pool profile client now carries the
  actual source facts (`stale`, `lastProbeAt`, `rateLimits`
  primary 300m / secondary 10080m `usedPercent`) into a
  fail-closed quota observation stamped with probe time —
  never fetch/refresh time — so unknown/stale/missing or
  exhausted windows refuse at claim and at the final gate,
  with percent derived from the windows. `profile()`
  preserves the observed profile and explicit factual
  observation validity beside availability-for-claim status,
  so rejected-lease restart recovery settles only on exact
  fresh no-lease/different-lease evidence and never on a
  wrong-profile, unknown or stale inspection. Simulated
  coverage only; not live or Windows-qualified.
  Execution-closure slice after the third PR #133 review
  (finding 3, ADR-0051): the child-adapter artifact format is
  now one self-contained `.mjs` entry importing only
  allowlisted `node:` builtins plus manifest-pinned
  `.exe`/`.dll` native files; resolution outside that closure
  (outside-root, absolute, package, dynamic import, require)
  refuses before execution, the entry loads from its exact
  verified bytes via a `data:` URL instead of by path, and
  native binaries spawn only through the host's
  digest-re-verifying `spawnPinnedNative()` API. Windows
  fixture slice (finding 4): the simulated Windows durability
  binding now carries its `platform` contract property,
  delivery-transport/entrypoint fixtures inject the Windows
  journal composition trio, reparse tests are privilege-aware
  (junction fallback), and helper digest/describe/timer
  coverage runs through a Windows-capable worker seam instead
  of POSIX shebang skips; `fsyncDirectory` is a no-op on
  win32 (directory fsync returns EPERM there and namespace
  persistence is not claimed until the qualified binding
  proves it), matching the gatekeeper/state-store precedent.
  Fourth PR #133 review round (3 findings): Pool quota
  normalization now binds to the actual limit-set array shape
  and requires observed `windowDurationMins` 300/10080
  windows (wrong/missing durations refuse; no invented
  duration identity), the child-adapter artifact format gate
  is a grammar-aware lexer over the verified bytes so
  comment/line-break/escape-separated import/export and
  dynamic-import spellings cannot load code outside the
  manifest, and helper worker cleanup settles on proven
  worker exit (awaitable `close()`) while the Windows policy
  test no longer forces a POSIX directory fsync on a Windows
  host. Simulated coverage only; not live, not
  Windows-qualified, not merged or deployed by this entry.
  Fifth PR #133 review round (2 findings): the hand-written
  lexer is replaced by acorn, a maintained complete module
  parser declared as a runtime dependency of the local-node
  daemon, judging the AST of the exact verified bytes — a
  classic-for division slash around a dynamic import can no
  longer hide it inside a misread regex literal — and the
  helper exit-proof test holds a bounded referenced timer so
  the Linux suite completes with zero cancelled tests.

### Added (registration launchId idempotency, ADR-0048)

- `POST /delivery-registrations` accepts an optional daemon-minted
  `launchId` (UUID): durable uniqueness scoped
  tenant+node+recipient, identical replay after a lost response
  returns the original receipt (same registration and server
  generations, `idempotentReplay: true`, current status), changed
  payload under the same launchId is `409 registration_conflict`,
  and concurrent identical requests settle to one row. Receipt
  gains `launchId`/`idempotentReplay`; requests without a
  launchId keep the legacy fresh-row behaviour. Expand-only
  migration adds `launch_id` + `registration_request_hash` with a
  partial unique index and a paired CHECK (both NULL, or launch_id
  set with a non-null sha256-hex hash — explicit `IS NOT NULL`,
  since a CHECK accepts UNKNOWN); create/replay/conflict are audited
  (`delivery.registration_create|_replay|_conflict`).
- The member-admin PostgreSQL harness migration down/up check now
  undoes this migration first (newest-first), asserting
  `launch_id`/`registration_request_hash` drop and return, before
  the Step E checks below it.

### Fixed (Local Node Daemon launcher preflight hardening, PR #131 review)

- Evidence output can no longer destroy validated state: the
  destination is canonicalized and checked against protected
  runtime paths (config/journal/anchor/state/registration/
  helper/rollout/credential files) before the disclosed
  outstanding-check write, link/hardlink aliases are refused,
  and the write is atomic via a protected tmp file + rename.
- Pool readiness is one predicate across observe/check/fencing:
  known-zero quota holds at the final gate, quota and snapshot
  timestamps are freshness/future-skew checked, expired/held
  leases refuse, the wire carries authoritative
  `sessionGeneration` (never echoed from the request), and
  recheck without lease pins is unknown.
- Native preflight checks all live facts (loaded thread,
  model/policy, exact process, observed env map, complete idle
  rollout incl. approval/hidden-waiting) collect-all, and
  `helper.codexHome` must agree with `localConfig.homeRealPath`.
- Windows journal preflight uses the builder's native handle
  inspector + ACL policy (also wired into runtime journal open);
  launcher tests use simulated Windows inspector/durability
  fixtures and are Windows-portable.
- Direct upstream reuse implemented (finding 7, ADR-0047
  superseding ADR-0045): the Rust helper links the pinned
  `agent-relay-node` crate by git rev with
  `default-features=false` through one allowlisted facade module
  (reimplementation modules deleted, denied module paths
  source-scanned); the Relaycast Rust client SDK is a
  build-graph dependency only, never instantiated. Send carries
  the final-gate deadline (`permit_expired` before connecting),
  receipt requires upstream turn-id agreement with the
  trailer/hash chain, and model/policy stay null (upstream
  `read_one` exposes neither). Windows qualification still
  builds the helper on the target machine and records the
  licence inventory.
- Helper qualification is observed, not asserted (finding 11):
  digest match first (unpinned bytes never executed), then a
  bounded 5s `describe` handshake compared field-by-field
  (facade protocol/ABI, pin, native linkage, Relaycast
  build-dependency vs client instantiation, ops, platform)
  holding with `helper_describe_unavailable` /
  `helper_capability_mismatch` / `helper_abi_unsupported`
  before any server write. Config gains required absolute
  `helper.codexExecutable`; `abiVersion` is the KANSO facade
  protocol and qualifies nothing alone.
- Registration cache is strict-parsed as runtime does and the
  server thread hash is enforced (hash-bound or explicit
  null-by-design); dead-letter count must be zero and fence
  facts are validated; CLI emits the bounded blocker list
  through the real logger with stable 0/2/3 exits, normalized
  error codes and redaction failure contained to a minimal
  safe evidence record.
- PR #131 second review round (4 P1): the native facade now
  compiles against the exact pinned upstream API with a
  committed `Cargo.lock` (`cargo check/build/test --locked`
  green on Linux, 26/26); the turn/start write itself is gated
  on the absolute deadline re-read at the write (no timeout
  halving; refusal forwards zero bytes, post-forward failure is
  ambiguous; post-spawn revocation remains unobservable to the
  one-shot helper and is recorded as such); env provenance
  reads the actual process environment via
  `ProcessTable::command_line(pid).environment` with exact
  canonical executable agreement, unknown when unreadable
  (never synthesized from command-line text); redaction failure
  emits only the hard-coded `evidence_redaction_failed` reason
  and the Pool credential is deny-listed at build time, so a
  safe-shaped raw code equal to a resolved secret cannot reach
  evidence or the real logger.
- Narrow spawn grant (Owner-approved hardening): every spawned
  child (helper transport, describe, durability one-shot/lock
  holder, DPAPI reader) receives only OS start variables with a
  deterministic system `PATH` (never inherited), no daemon
  secret, and an explicit cwd; the DPAPI reader spawns absolute
  system PowerShell. The send grant handed to the helper is
  capped at spawn to 25s however far the permission/Pool lease
  deadline sits. ADR-0047 and launcher docs updated to the
  compiled-on-Linux / committed-`Cargo.lock` reality; Windows
  qualification remains pending.

### Added (Local Node Daemon production launcher + preflight)

- Production launcher reusing the AgentWorkforce-proven local
  delivery seam under a thin KANSO wrapper (reuse map:
  `apps/local-node-daemon/docs/launcher-reuse-map.md`; direct
  `agent-relay-node` linkage per ADR-0047, no BUSL code copied,
  Relaycast client SDK build dependency only, attribution in
  the daemon NOTICE). KANSO keeps
  server/queue/identity/audit/admission/journal/ACK.
- Versioned launcher config schema (`composition.launcher`,
  `schemaVersion: 1`, JSON Schema contract in
  `apps/local-node-daemon/config/launcher-config.schema.json`):
  unknown version/key fails closed, `REPLACE_*` rejected, secrets
  by reference only (env name / DPAPI file). One production
  dependency builder wires native transport (hash-pinned helper),
  Pool observe client, durability binding and registration cache
  for both `run` and `preflight`.
- Capability-limited `preflight --config` command: no
  claim/submit/ACK/fence/CAS/recovery ports composed, journal
  scanned read-only, evidence JSON with hashes/metadata/blocker
  codes only, `exactRunReady: "not_evaluated"`, exit codes
  0/2/3. Outstanding-check is a disclosed server write, at most
  once and only with `--approve-outstanding-check-write`, else
  blocker `outstanding_check_write_not_approved`;
  `envProvenance=unknown` blocks as `env_provenance_unknown`;
  retired-binding fixtures block as `binding_changed` with no
  inheritance or rebind.
- Pool authority is a real observe-only wire client (endpoint +
  credential reference, timeout, response schema validation,
  fake-server wire tests); it never acquires/renews/releases a
  lease. No merge, deploy, provisioning, live preflight,
  exact-run or cutover in this slice.

- Contract alignment with server PR1: defer wire body sends
  `proofOutcome` (not `outcome`) with detailed `reasonCode`;
  exact-body contract test added.

### Added (Local Node Daemon Step E gate closure — daemon PR2)

- Daemon side of the Step E gate-closure plan (base `57a3c00`):
  RelayClient allowlist gains `GET /queue/mailbox-fence`,
  `POST /node/outstanding-check` and the delivery
  `defer`/`disposition-confirm` paths in `single_route` only
  (shadow unchanged, fence acquire/release stay operator-held
  with the recipient token). Gatekeeper config now pins
  `expectedFenceEpoch` + `expectedIdempotencyKey` +
  `expectedMessageId` and named-per-gap `ownerAcceptedGaps`
  (default empty, G3 nonwaivable).
- New pre-claim gate at the end of readiness
  (`src/composition/preclaim-gate.mjs`): sealed-fence verify
  (epoch/sender/idempotency/consumed message, pending 1 /
  claimed 0), G3 outstanding-check (zero outstanding + journal
  anchor match), G5 provenance, G6 evidence thread-ref mode fixed
  pre-claim from the server-stored hash and persisted, and
  dispositionGate over G1–G7. Admission carries the journal
  anchor; claim/grant provenance is validated with no local
  fallback.
- `S1CanonicalConfirmer` branches deferred to G1 defer
  (proven-not-submitted proof) and aborted/proven-not-submitted/
  denied to G2 disposition-confirm before evidence mapping;
  response loss replays the identical body once, conflict holds
  `canonical_pending` with no ACK. ACK reconcile uses
  `ackStatusDecision` over the extended delivery status.
- G7 receipt recovery: a digest-only receipt anchor is persisted
  before the one send (persist failure refuses proven-not-
  submitted); recovery after restart tries `observeDigest`
  (same receipt binding/hash-chain, no payload/lease) before the
  `in_doubt` block and reconciles exact matches through the
  existing path — never a resubmit or replacement permit.
- Docs: one-message ingress procedure no longer BLOCKED on
  pre-claim proof (sealed fence is the proof; operator holds the
  recipient token), disposition contract v2 updated to the wired
  contract. No merge, deploy or live change in this slice; the
  gate holds before claim against a server without the PR1
  endpoints.
- Contract alignment with daemon PR2: defer requires
  `proofOutcome` + detailed `reasonCode` (legacy `outcome`
  rejected), and outstanding-check returns server-bound
  `provenance` including `routeEpoch`.

### Added (Step E server gates, ADR-0046)

- Delivery disposition endpoints (node credential):
  `POST /deliveries/:id/attempts/:attemptId/defer` (proven-not-
  submitted proof, releases to pending, restores `attempt_count`
  exactly once) and `POST .../disposition-confirm`
  (`deferred|aborted_before_effect|proven_not_submitted -> pending`,
  `denied -> claimed`), exact derived-command binding, replay-safe
  via the evidence ledger, never overriding conclusive evidence.
- `POST /node/outstanding-check`: journal-anchor continuity
  (monotonic, sticky per registration) plus single-page capped
  enumeration of open attempts (`admitted|in_doubt|
  canonical_pending|ack_pending`); over cap fails closed.
  Admission carries/updates the anchor in the grant transaction.
- Claim/grant server-bound provenance (message/delivery/node/
  registration generation/home+thread hashes), G4 ack fields
  (`batchId`/`ackedAt`/`attemptEvidenceState` + ack-status alias),
  and P10 route cutover `expectedEpoch` CAS with from/to/expected
  audit and claimed-unacked handback block. One expand-only
  migration. No merge, deploy or live run in this slice.

### Added (Local Node Daemon Windows durability primitives)

- `kanso-native-helper` now implements the full
  `NativeWindowsPrimitives` surface in dependency-free Rust,
  handle-based Win32 only: `inspectByHandle` (reparse tag,
  hardlink count, volume+file-id identity, owner/DACL ACEs with
  protected-DACL flag, alternate-data-stream names, GUID final
  path; missing path returns `exists: false` facts, a NULL DACL
  is reported as Everyone-full so policy refuses, unparseable
  ACE types refuse as `inspection_unknown`), persistent
  `lockHold` (`LockFileEx` exclusive/fail-immediately at share
  mode 0, ready-file sync point, release on `.release` inbox
  sibling or stdin EOF, OS release on process death), guarded
  `appendWriteThrough` (base64 or legacy text payload; mandatory
  nested `guard` ACL policy plus pinned `expectedIdentity`/
  `expectedFinalPath`, re-verified on the exact open handle —
  reparse/hardlink/ADS/ACL breach or identity swap refuses
  before any byte is written), guarded `flushFile`, anchor tmp
  write/flush/read/remove with CREATE_NEW protected DACLs, and
  the existing `createProtected`/`moveReplace`/`verifyProcess`.
  Owner SIDs are validated before SDDL interpolation. Non-Windows
  builds fail closed with `native_unavailable` for every
  primitive op (`lockHold` still writes its ready file so a
  waiting parent terminates). Implemented is not qualified: the
  frozen guard/lock/ordering/crash matrix must rerun on real
  Windows/NTFS (Gate 3) before any durability claim; power-loss
  durability remains not claimed and namespace persistence
  unqualified. The production linkage is
  `apps/local-node-daemon/src/durability/helper-primitives.mjs`:
  `HelperWindowsPrimitives` implements the synchronous
  `NativeWindowsPrimitives` seam over the helper (persistent
  `lockHold` child for the single-writer lock, ready-file sync,
  release on stdin close so daemon death releases the lock;
  while held, journal/anchor mutations execute inside the holder
  process itself, dispatched through a request/response file
  inbox beside the ready marker (synchronous file IPC: the sync
  contract blocks the Node event loop, so async stdin writes
  after the initial line could never flush and consecutive
  append/flush would stall; a real child-pipe regression covers
  acquire-then-consecutive-mutations with no yield; each
  request is consumed by atomic rename to a `.claimed` sibling
  before dispatch, and a failed consume refuses
  proven-not-submitted without dispatch or later retry), never an
  independent worker that could outlive lock ownership;
  holder death fences every later mutation, transport `error`
  events fence without counting as exit proof, and release
  settles only on positive exit proof, cleaning the stale ready
  marker after proof), and
  `createHelperDurabilityBinding` returns null while unqualified
  or digest-mismatched, so production stays `native_unavailable`
  until Gate 3 records the exact binary digest. No merge, deploy
  or live run in this slice.

### Added (Local Node Daemon native helper, Step A extraction)

- `apps/local-node-daemon/native/kanso-native-helper`: zero-dependency
  Rust helper reimplementing the allowlisted AgentWorkforce seam
  behaviour over public interfaces (ADR-0045; no upstream crate
  linked, Relaycast excluded entirely, KANSO Relay remains the
  queue/admission core). It joins the existing Codex session via
  `app-server proxy` (WebSocket framing through the raw-byte
  tunnel, validated upgrade and masked frames) with a scrubbed
  environment (both homes
  pinned, credential overrides removed), never a fresh server;
  sends only into an already-loaded thread with a visible turn;
  observes rollout state (idle only on a terminal event) and
  receipts over the exact suffix after the pinned snapshot,
  hash-chained from observed bytes; observes process identity as
  structured facts with environment provenance `unknown` until
  actually observed; Windows handle inspection returns
  `inspection_unknown` until implemented to contract.
  `HelperNativeTransport` enforces qualification by verifying the
  exact helper file digest before every spawn and refuses every
  operation while unqualified/missing/replaced. The proxy child
  is guard-owned (killed and reaped on every exit path, including
  handshake/initialize failures) and all proxy reads and writes
  share a 20s deadline below the daemon's 30s spawn timeout, so a
  silent or non-reading proxy fails closed inside the helper
  instead of being orphaned when the daemon kills the helper; the
  daemon spawn also raises `maxBuffer` so large receipt chains
  cannot fail as `native_unavailable`. Web test workers are
  capped at two when `CI` is set, after the
  visual-remediation deep-link test exceeded its 20s wait in
  the PR #126 CI run. Adding the local-daemon unit suites to
  CI is still pending: the CI workflow does not run them yet,
  so this entry claims no CI pass for the daemon suites.
  Fail-closed
  until Gate 3 qualification on Windows. No merge, deploy or live
  run in this slice.

### Fixed (Local Node Daemon gatekeeper budget identity)

- The one-claim gatekeeper budget is now keyed by run ID alone,
  independent of the configured `statePath` and of where the
  `--config` file sits: the config must declare an absolute
  `budgetRoot` (the fixed, protected budget directory), production
  requires it to be the continuity anchor's directory
  (`gatekeeper_budget_root_invalid` otherwise, before journal
  open), and the record file is always
  `gatekeeper-<runId>.json` inside it (run ID normalized to
  lowercase). A declared `statePath` that does not resolve to
  exactly that canonical path fails closed with
  `gatekeeper_state_path_invalid`, copying the config byte-for-byte
  to another directory still resolves to the same spent budget,
  and reusing one `statePath` for a different run ID gets an
  independent budget file instead of a binding mismatch.
  Previously, pointing `statePath` at a fresh file — or copying
  the config elsewhere — reset a spent budget for the same run
  ID. No exact-run, merge or deploy in this slice.

### Fixed (Local Node Daemon composition state store fsync on Windows)

- `CompositionStateStore` now fsyncs its tmp file through a
  read/write (`r+`) handle before rename, like the gatekeeper
  persist: Windows cannot flush a read-only handle, so the previous
  `r` handle made every persist fail there. An fsync failure still
  aborts before rename and publishes nothing in memory; directory
  fsync remains POSIX-only and Windows directory durability is not
  claimed.

### Added (recipient mailbox fence, ADR-0044)

- `POST|GET|DELETE /queue/mailbox-fence` on the caller's own
  mailbox: acquire proves pending+claimed zero across **all**
  senders (dead-letter reported, not blocking) and fences the
  mailbox for exactly one allowed `(sender, idempotencyKey)` send
  (TTL 60–3600s); status is a passive one-statement snapshot of
  fence + all-sender counts; release requires the exact epoch.
  The send transaction takes the same per-recipient advisory lock
  and gates every enqueue: the allowed send seals the fence with
  its message id, any other sender (including human) gets
  `409 mailbox_fenced`, and a group send touching a fenced
  recipient rolls back whole. New `mailbox_fences` table
  (expand-only migration); no fence row means behaviour unchanged.
  Closes the P2 check-then-claim TOCTOU the sender-scoped shadow
  summary cannot. Expiry is fail-closed: an expired but unreleased
  fence keeps blocking enqueue/redeliver/acquire until explicit
  epoch release; concurrent same-key replay of the allowed send
  returns the winner. No deploy/exact-run/live message in this
  slice. Deadline checks use the database wall clock after the
  advisory lock, so a send that waited past expiry is refused.

### Added (Local Node Daemon one-claim gatekeeper, plan v3 P1+P2)

- Optional `gatekeeper` config pins exactly one cumulative claim per
  run ID across restarts: a durable, digest-sealed reserve record
  (recipient/registration/generation/expected route epoch/sender/
  message/deadline) is created before any claim, `claim_in_flight`
  is persisted before the claim request is sent, and only proven
  `not_claimed` may relaunch — lost response, crash mid-request,
  definite denial, idle and pin-mismatch claims all spend the
  budget and fence later launches. Pre-claim ingress check (passive
  shadow summary for exactly the pinned sender, now allowlisted in
  `single_route` only under a declared gatekeeper) requires
  `pending: 1, claimed: 0, deadLetter: 0`; sender/message/epoch/
  generation are pinned again after claim, before the handler. The
  `run` loop stops terminally once the budget is spent. ADR-0043;
  ingress/legacy-reader-fence procedure in
  `apps/local-node-daemon/docs/one-message-ingress-procedure.md`.
  No exact-run, real message or route change in this slice.
  P2 is BLOCKED for exact-run: no pre-claim proof of mailbox
  exclusivity exists (sender-scoped summary, no server producer
  gate) and no permission is widened to close that gap. The
  gatekeeper tmp file is fsynced via a read/write (`r+`) handle
  before rename, failing closed on fsync error; Windows directory
  durability remains P6, not claimed.

### Added (Local Node Daemon P6/P7 qualification evidence, plan v3)

- Fail-closed evidence validators for Windows durability (P6) and
  Gate 0 successor binding (P7): exact case sets for ACL/reparse/
  hardlink/ADS guards, single-writer lock, flush/anchor ordering and
  crash recovery at journal/admission/submit/evidence/ACK
  boundaries; successor evidence must be fresh, own-resource
  verified, route `legacy`, daemon `disabled`, with no predecessor
  token/registration/lease inheritance. Validator clock options
  must be finite, each case must report its own semantic reason
  code, verdicts separate schema from qualification failures, and
  `tokenRef` must use the `token-ref:` namespace with
  credential-shaped values refused, and the issued credential
  full format (`kr_`/`kn_`/`kv_` + 64 hex) is refused in any
  evidence field or key, including the native `provenanceRef`,
  without echoing the value. No native Windows binding
  is linked and no durability, exact-run or route change is claimed;
  packet in
  `docs/testing/local-node-daemon-p6-p7-packet-2026-12-30.md`.

### Added (Local Node Daemon P3 disposition contract v2, G1–G7)

- Added the disposition contract v2 (`apps/local-node-daemon/docs/
  disposition-contract-v2.md`) with a pure client reference
  implementation and tests closing gaps G1–G7 at contract level:
  post-claim defer/release, canonical confirm for non-evidence
  dispositions, outstanding enumeration with journal continuity,
  ACK-status lookup, claim/grant provenance, evidence thread-ref
  alignment, and digest-only receipt recovery. Validation is
  schema-first and fail-closed (exact full binding on every result,
  own-key disposition enum, well-formed anchor/state, and a linked
  outstanding cursor chain — first `requestCursor` null, each later
  page's `requestCursor` equal to the previous `nextCursor`, final
  `nextCursor` null, so dropped/spliced/reordered pages block);
  defer builds only on explicit pre-inject proof, and G3
  outstanding evidence is nonwaivable in the pre-claim gate.
  Server endpoints remain pending, so the gate stays shut for a
  real message; no exact-run or route change is authorized.

### Changed (desktop decision/composer, link rows, sidebar, agent card, UI fix 2026-12-30 B+C)

- Decision cards render plain on desktop (no avatar/name/bubble
  chrome, sr-only name/time, Monitor keeps one disposition line);
  the desktop composer is a full-width pill with `+` attach and a
  round send button, no mic. Link rows share the file-row frame
  with one-line small metadata. The left sidebar is 88px with
  token-sized labels, and Settings agent cards lead with the role
  over up to two lines via shared `AgentNameTitle`.

### Fixed (conversation list/File stale states, UI fix 2026-12-30 A)

- Switching the Tất cả/Cá nhân/Nhóm filter no longer shows the
  previous kind's rows or total while loading or after a fetch
  error: the pane shows a `…` total placeholder, `aria-busy`
  follows the actual in-flight request, and a settled error is
  labelled unavailable instead of loading, while the open
  conversation stays put.
  Search-empty now wins over a zero total (with Hiện tất cả
  clearing the query and an empty kind tab), and an empty kind
  tab names itself instead of claiming no conversations exist.
- The File tab distinguishes loading (`Đang tải file…`) and
  error (`Không tải được file…`) from a genuinely empty list,
  resets its filter when mode/identity/access/thread changes
  (a same-thread refresh keeps it), names the empty kind per
  filter with a Hiện tất cả action, and counts in the filter's
  unit (`3 liên kết`; Tất cả counts `mục`).

### Fixed (shadow-summary endpoint classification)

- Classified `GET /queue/shadow-summary` as a token endpoint in the
  ADR-0028 endpoint matrix, closing the CI endpoint-matrix failure
  for the Local Node Daemon activation PR.

### Fixed (Local Node Daemon runtime fingerprint drift, AC-03-R1)

- The `single_route` run loop now pins a SHA-256 runtime
  fingerprint derived from the validated original config used to
  construct the Relay client and composition, and compares every
  config re-read — including the first, closing the startup gap —
  before `runOnce`. Only disabling the daemon and
  `shadow.intervalMs` are live-editable; any other drift (identity,
  route, `baseUrl`, token env-var references, paths, expected/local
  binding, provider session, node, Pool/native/durability
  declarations) stops held `identity_changed` with no in-process
  rebind. ADR-0041 now describes the composed production handler
  instead of the former `handler_not_composed` refusal.

### Fixed (Local Node Daemon activation Gate 1, AC-02–AC-04)

- Pool fencing is rechecked synchronously after the final admission
  await and again at permit consumption, so takeover/release/quota
  exhaustion/expiry during the final gate refuse with zero sends.
- The production entrypoint composes the journal/state/anchor/
  registration boundary with the exact-binding Codex adapter and an
  external Pool authority; missing native/Pool/durability components
  fail closed before claim and live execution stays disabled.
- Shadow summary counts only an explicit 1–16 sender UUID allowlist
  (`shadow.senderAgentIds` -> repeated `senderId`), echoes the scope,
  and documents the auth-bookkeeping exception requiring Owner
  acceptance before Gate 2; it is handler-passive, not whole-HTTP
  side-effect-free.

### Fixed (Local Node Daemon ACK recovery, AC-01)

- Settled/delivered journal attempts without a proven ACK-completion
  marker bound to the exact journal + command/entry/batch are now
  pending ACK: recovery reconstructs the exact intent from the
  journal (crash/write failure between journal-settled and
  intent-write, or a lost state file), reconciles the server ACK by
  lookup, and blocks any new claim until every such attempt
  resolves. Completion is recorded atomically with intent-clear
  only after the ACK is proven; failure at completion/intent-clear
  stays `ack_unknown`. Unbound/mismatched intents hold and are never
  ACKed from the store alone.

### Added (Local Node Daemon entrypoint + passive shadow summary, ADR-0041)

- `GET /queue/shadow-summary`: handler-passive own-recipient counts
  (`pending`/`claimed`/`deadLetter` + `snapshotAt` + `version: 1`)
  from one SELECT scoped by the token's recipient + tenant and the
  explicit sender allowlist; `Cache-Control: no-store`, no requeue/
  claim/ACK/audit mutation in the queue handler. Shadow no longer uses
  `GET /queue` (which requeues expired leases).
- Production daemon entrypoint (`check-config` / `run-once` / `run`)
  with modes `disabled | shadow | single_route` (default disabled,
  no network when disabled), versioned config with unknown-field
  rejection and secret env-var names only, a per-mode client network
  allowlist (shadow reaches only health + shadow-summary),
  single-instance lock per registration, bounded shadow loop with
  config re-read and safe-boundary stop, and metadata-only logging.
  `single_route` run refuses until the journal handler composition
  lands; nothing is merged, deployed or run against the live queue
  by this slice.
### Added (Local Node Daemon composition + disposition contract v1, ADR-0042)

- Froze the versioned disposition/recovery contract
  (`apps/local-node-daemon/docs/disposition-contract-v1.md`, packet
  R2/R3): delivered, deferred, denied, proven_not_submitted,
  failed_before_effect, admitted_without_submit, evidence_pending,
  canonical_pending, in_doubt and ack_unknown with exact
  request/response/auth/binding/idempotency, canonical state,
  lease/attempt effects, current-permission deadline/fencing,
  outstanding/continuity, missing journal/anchor, ACK lookup and
  revoked-node operator path. Server gaps (post-claim defer/release,
  canonical confirm for deferred/aborted/denied, outstanding
  enumeration, ACK-status lookup) hold `canonical_pending` instead
  of synthesizing success and block canary until closed.
- Production composition root (`apps/local-node-daemon/src/composition/`)
  wiring `runOnce` single_route to the real journal sidecar:
  recovery before claim, readiness/Pool/quota/busy pre-check before
  claim, deterministic per-attempt commandId, S1 admission/canonical
  adapters with lookup-before-resume and retained byte-identical
  evidence, one journal permit authority, bounded lease renewal,
  durable ack intent with lookup-gated reconcile. ACK only after
  durable settled `delivered`. Fault tests run against a
  DTO-faithful mock Relay with the real journal on disk. Not merged,
  deployed, shadowed or canaried by this slice.
### Added (Local Node Daemon Codex seam adapter + Pool/quota, packet §4C)

- Production adapter (`apps/local-node-daemon/src/codex-seam/`)
  wrapping the Codex B wrapper's three observations with exact
  expected-binding validation (registration/recipient/generation/
  home/thread/workspace/model/policy; mismatch refuses with send
  count 0), approval-pending deferral, and a fail-closed
  `native_unavailable` transport: no upstream binary is built,
  linked or run, and submitted/delivered is never simulated.
  Transport provenance must match the frozen pin
  `AgentWorkforce/relay@6c500d5f3b5f1407c476ad84a647087d1840c73a`
  with `default-features=false`; denied capabilities (steer,
  queue-send, telemetry, …) are rejected at construction.
- Daemon-local Pool/quota logic (`apps/local-node-daemon/src/pool/`):
  eligibility and home selection by fresh quota, lease
  acquire/renew/release with fencing epochs and bounded renewals,
  pre-intent and final-gate fencing/expiry/quota checks composed
  into the permit final gate, quota-low/stale deferral without
  burning an attempt, quota-exhausted-mid-turn hold with
  checkpoint and no resubmit to another home until
  non-injection is proven, and successor registrations inheriting
  nothing (`successor_not_qualified`, R1 Gate 0).
- `NOTICE` attribution and `docs/artifact-provenance.md` (pin,
  features, Apache-2.0-only scope, license-inventory and rebuild
  plan, Gate 3 evidence list), stating plainly that no native
  artifact exists yet. Linux unit tests only (simulated seam);
  no merge, deploy, shadow, canary or native experiment.
### Added (Local Node Daemon Windows durability contract, workstream D)

- Durability contract freeze v1 (activation packet §4D + R4) in
  `@kanso-relay/local-daemon`: `DurabilityBinding` seam (handle-based
  inspector, single-writer lock, append+flush, anchor publication,
  atomic protected provisioning), exact native Windows plan as data
  (LockFileEx, GetFileInformationByHandleEx, GetSecurityInfo,
  FlushFileBuffers file flush, MoveFileExW with no write-through flag),
  crash/recovery table + pure classification, error classification that
  keeps recorded intent, and a minimal operator-surface contract
  (status/stop/health/held metadata/reconcile/rollback, no
  force-resend). No native Windows binding is linked: `win32` fails
  closed with `native_unavailable`, `REPLACEFILE_WRITE_THROUGH` is
  forbidden, namespace persistence is unqualified, and no Windows
  durability is claimed pending Gate 3 native qualification. POSIX
  behaviour is unchanged behind the same seam. See
  `packages/local-daemon/WINDOWS-DURABILITY.md`. Not merged, deployed,
  shadowed or canaried by this slice.

### Fixed (trial nginx delivery proxy)

- `apps/web/nginx.trial.conf` now proxies the S1 delivery prefixes
  (`/deliveries`, `/delivery-nodes`, `/delivery-registrations`,
  `/delivery-routes`, `/delivery-holds`) to the API. They previously
  fell through to the static dashboard, so daemon admission/evidence
  and operator provisioning were unreachable through the trial host
  even though the API served them. Pinned by `nginx-proxy.spec.ts`.

### Added (Local Node Daemon real-Relay single route, ADR-0040)

- Fixed CI e2e migration down/up check: the member-admin PG harness
  now undoes/re-applies the ADR-0035 delivery migration (newest)
  before the decision-cards migration it previously assumed was last.
- Hardened the S1 `deliveryAttempt.payloadDigest` guard to require a
  string before the bare-hex SHA-256 check, so non-string JSON values
  cannot pass through regex coercion.
- Hardened per Codex RR-02-R1/R2: a configured S1 registration now
  requires a well-formed `deliveryAttempt` bound to that
  registration and the claim lease before the handler runs, and an
  unreadable successful POST body is `relay_outcome_unknown`
  (held for reconciliation, never idle or blindly re-claimed).
- Hardened per Codex RR-01…RR-04: ACK result validated against the
  real `AckResponse` (missing/malformed never reports acked), full
  `ClaimResponse` binding validated before the handler (malformed
  holds, never idle), `redirect: "error"` so 307/308 cannot re-send
  a POST, settlement contract fixed to the Sidecar
  `{status:"settled", disposition}` shape.

- Narrow real-Relay HTTP client + strict disabled-by-default config
  (one recipient, HTTPS, secret env-names only) + shadow mode that
  never claims + single-route runner claiming at most one entry and
  ACKing only after a durable settled disposition; no POST auto-retry,
  ambiguous outcomes hold for reconciliation. Not enabled, merged,
  deployed or run against the live queue by this slice.

### Added (Local Node Daemon integration rehearsal, ADR-0039)

- L3 fault-matrix rehearsal (F-01…F-08, 32 tests) composing the
  journal sidecar, Codex B wrapper over `MockCodexSeam`, and
  FakeS1/FakePool through explicit test-only adapters in
  `apps/local-node-daemon/test/integration/`: one permit authority
  (wrapper inspect/consume delegates to the journal `SubmitPermit`
  at the consume point, replacement issuance disabled), field-by-field
  S1↔journal grant mapping with provenance for context-sourced
  fields, disposition→evidence and wrapper-outcome mapping tables
  where unmappable dispositions hold `canonical_pending` instead of
  fabricating an evidence kind. No production entrypoint, active
  route, merge or deploy.
- Codex I-01/I-02/I-03 rework: composed final permission gate after
  wrapper awaits/lane wait with `now >= deadline` expiry, distinct
  server-binding vs submitted-content digests linked by shared
  `AttemptDigestBinding` v1, and durably retained canonical evidence
  replayed identically after response loss/restart.
- Codex I-01-R1/I-03-R1 rework: the final permission gate now runs
  the shared strict `evaluateInjectPermission` validation
  (literal-boolean `allowed`, well-formed timing, no
  allowed/denial/deadline contradiction) on the fresh final recheck
  response, and the retained canonical payload is published to the
  in-memory cache only after its durable write succeeds, so a
  storage failure cannot skip persistence on recovery.
- Fixed a sidecar grant-intake defect the rehearsal confirmed: a
  grant missing `injectPermission` threw `TypeError` after
  `intent_prepared`, and a grant missing
  `admittedAtMs`/`idempotentReplay` journaled and injected.
  Structural intake validation now holds malformed grants as
  `admission_unknown` with zero submits; the permission verdict
  remains the pre-submit gate recheck's job.

### Added (Local Node shared contract, pure types/schema/fixtures)

- `@kanso-relay/shared` now carries the Local Node contract
  vocabulary (R1–R6): canonical IDs and minters, the three
  independent state axes, delivery-owner/registration/receipt
  binding shapes, the actor attestation matrix as data, Pool
  lease check mapping with fail-closed verdicts, plus a JSON
  Schema, pure validators and shared test fixtures. Review fixes
  C1/C2/R6: `registrationGeneration` and `sessionGeneration` are
  distinct branded counters bound side by side, `homeIdentityLocal`
  never appears in server-safe bindings (only the opaque
  `accountHomeIdentity` does), a Pool `ok` must bind current
  ownership/lease scope/`poolLeaseRef`/`fencingEpoch` against the
  expected current lease, and a `session_processing` lease renews
  for the whole session lifetime past attempt settled/ACK —
  `sidecar_owned` renews/releases by the sidecar, `external_owned`
  is observe-only for the sidecar, with stop/handover receipts
  governing release and ownership transfer. Data only: no
  admission, evidence projection, inject or Pool call is
  implemented or wired by this change (ADR-0036).

### Added (S1 delivery admission/evidence, ADR-0035)

- Server admission/evidence slice for the Local Node Daemon:
  expand-only tables for nodes, registrations, route ownership,
  delivery attempts and append-only evidence events; admission CAS
  with immutable delivery-owner binding and same-`command_id`
  idempotent replay; `in_doubt` hold blocking requeue/claim/
  redeliver after grant; exact receipt binding and idempotent
  evidence; operator provisioning/cutover/revoke/reconcile/
  redeliver (admin, audited). Every recipient stays on the legacy
  route by default — no inject path, no cutover, no deploy in this
  change. Replay/lookup separates the historical grant from live
  inject permission (re-checked lease/revoke/epoch/generation,
  fail-closed denial with the historical grant in details), and an
  authorised operator can append late exact evidence to a revoked
  node's old attempt (`reconcile-evidence`, audited) without
  granting any new admission/inject rights. Evidence idempotent
  replay enforces tenant + actor ownership before returning
  recorded evidence (S-A1): an unrelated same-tenant node is denied
  on first submission and replay alike, while the owning node and
  an authorised same-tenant operator can still replay.

### Added (local daemon sidecar journal slice)

- New `packages/local-daemon` library slice (ADR-0037) implementing
  the 2026-12-29 sidecar journal specification: append-only fsync
  journal with hash-chained records, torn-tail sealing and
  fail-closed corruption handling; an external continuity anchor so
  a missing/empty/truncated/replaced journal fails closed instead
  of looking fresh; Windows ACL/reparse policy abstractions that
  fail closed without a native inspector; static
  one-recipient/one-home/one-thread registration; Pool lease check
  interface (no credential read, no account selection); locked
  intent → admission → `inject_started` → one submit → outcome →
  canonical confirmation → `settled` → disposition/ACK ordering,
  with every disposition gated on server canonical confirmation,
  concurrent same-command calls coalesced to one submit, and
  crash/ambiguous outcomes held as `in_doubt` and never
  reinjecting; redacted health. Library only — no daemon
  entrypoint, no active delivery path, no deploy. Windows
  qualification (spec §10.2) is still required before any active
  use; no Windows fsync/durability claim is made.
- Sidecar journal review fixes (J-A1/J-A2, ADR-0037 amendment):
  admission retains the exact grant + `injectPermission` and the
  pre-submit gate rechecks fresh current permission (last awaited
  step) together with Pool recheck and local
  model/policy/process/thread/idle/integrity preflight, so
  invalidation/expiry during any await aborts with zero submits; the
  submit route spends a one-shot `SubmitPermit` minted only after
  `inject_started` is durable. Pool port is contract C2 (registration,
  both generations, purpose, expected lease/fence/ownership/scope
  persisted in the attempt, local/server projections separate) with
  the R6 external-owned observe-only lifecycle boundary. Recovery of
  a missing local attempt now requires registered continuity plus
  authoritative outstanding=none, otherwise it holds.
- Grant-binding validation fix (J-B1): the admission grant's server
  binding is compared against the fixed canonical field set with
  per-field types, so an empty/partial grant binding, a missing
  identity/generation/lease field, an unknown (including local-only)
  key or a malformed value now fails closed at intake and at the
  pre-submit gate instead of passing uncompared.

### Added (Codex B wrapper interface slice)

- `apps/local-node-daemon` adds the Codex B wrapper as a
  dependency-free port interface with in-memory mocks and unit tests
  (spec 2026-12-29, ADR-0038): seam allowlist/denylist guard, exact
  thread/home binding and model/policy preflight, clean-env
  construction, busy-wait deferral without steer, and path-free
  canonical evidence. The wrapper is observation-only —
  `verify`/`submit`/`observe` return observations for the sidecar,
  which owns claim/admission/journal/settlement/ACK — with exact
  receipt event integrity (correlation marker, payload digest of the
  exact payload, rollout identity/offset/sequence/tail hash, and a
  hash chain from the pre-submit tail; unreadable fails closed),
  a same-command idempotent guard plus per-thread submit
  serialization against double submit, and `in_doubt` on ambiguous
  submit. Submit now requires a mandatory sidecar one-shot permit
  (exact binding, atomically consumed after separate busy/verify,
  always `Hide::Never`, never re-armed after a transient, no
  replacement permit for the same attempt after ambiguity/crash)
  through a shared injected permit authority (lane + guard across
  wrapper instances, frozen input snapshots before queueing), and
  receipts/process joins require positive complete-event
  (`eventComplete`) and env-provenance proof — unknown or torn
  fails closed. No upstream library or binary is linked or run, no route
  is active, and no qualification result is claimed; linking B
  remains gated on footprint/license acceptance and the spec §10
  matrix. Run `pnpm test:local-node-daemon`.

### Changed (decision card compact UI)

- Decision card is now compact native style (Owner chốt
  2026-12-28): only the question and the choices, no status
  badge, deadline, decider list or separate result line. The
  chosen option is emphasised with a solid border and filled
  check; the rest fade behind a dashed border. Expired,
  cancelled, error and unauthorized states keep one short
  line; the outcome stays available to screen readers.

### Added (decision card backend/shared contract)

- Canonical `decision_request` data parts are validated at the
  shared envelope gate (one card per message, text fallback,
  2–8 immutable options, 1–16 known deciders, expiry required
  and at most 30 days); client-authored `decision_response`
  parts are rejected everywhere with
  `decision_response_forbidden`. Only the atomic resolve
  service creates the encrypted canonical response message,
  fanout and metadata-only audit in one transaction.
- Agent resolve/cancel use
  `POST /threads/:threadId/decisions/:decisionId/resolve|cancel`;
  human cookie-session equivalents live under `/human/threads/...`
  so CSRF/session-gate rules stay on the existing human surface.
  MCP grows to 11 tools with `resolve_decision`, a thin shell
  over the same service; `send_message` has REST parity for
  decision requests. Message DTOs expose server-computed
  `decision` state (`can_resolve`/`can_cancel` per viewer);
  admin metadata projections omit it.
- Decision state/tombstone/idempotency tables are opaque (no
  question/label/option/decider plaintext; idempotency key and
  option stored as HMAC hashes). Artifacts are retained until
  the later of creation + 90 days and
  `max(expires_at, terminal_at)` + 7 days (Owner chốt
  2026-12-28); the minimal tombstone is indefinite. Transport
  TTL/ACK/admin purge cannot delete artifacts before the
  guarantee. ADR-0034 records the decision; contract in
  `docs/api/rest.md` §5.17 and `docs/api/mcp.md` §3.10.
  Queue entries still expire on transport TTL (unacked 7 days,
  acked 24 hours, dead-letter 14 days) without deleting
  artifacts; Monitor shows no cancel button — choosing an
  option is its only write exception.

### Added (decision card frontend)

- Shared Messenger/Monitor decision card (plan
  `docs/plans/decision-card-v0.1.md`, spec M9 §4.8): a valid
  canonical `decision_request` data part renders as a card
  with question, context, deciders, expiry and ≥44px option
  buttons instead of raw JSON; the canonical fallback text in
  the same message is suppressed only when the card renders
  and kept for unsupported/malformed cards. Pending, sending,
  resolved, expired, cancelled and error-with-retry states,
  unauthorized reason when the server DTO's `can_resolve` is
  false, long text and up to eight options stacking
  vertically. Resolve/cancel go through a separate API client
  (`lib/decision-api.ts`) on each transport's single
  credential — cookie for human Messenger/Monitor, Bearer
  for the viewer token — with an idempotency key reused on
  retry of the same option; Monitor still has no composer,
  the option buttons are its only write exception. Free-text
  messages render unchanged and never close a card;
  `decision_response` renders as a recorded-decision notice.
  Simulated coverage: `decision-api.test.ts`,
  `decision-card.test.tsx`, adapter wiring and shared-timeline
  Messenger/Monitor cases in `conversation-workspace.test.tsx`,
  plus the simulated screenshot harness
  `apps/web/src/test/decision-card.html` captured by
  `scripts/decision-card-screenshots.mjs` (desktop + 390px).

### Changed (Messenger mobile composer floating pill)

- Below `md` the Messenger composer is now its own floating
  pill, separate from the floating bottom-menu pill (8px gap
  of chat between them, no shared background), following the
  Owner's Muse reference screenshots chốt 28/12/2026 (plan
  `docs/plans/mobile-composer-pill-v0.1.md`, PR #108). Attach
  (plus) and send (round arrow-up) sit inside the pill; send
  appears only when the hook's `mobileSendVisible` view-state
  says there is something sendable (text, a ready attachment
  for file-only sends, or a send in flight). On one line the
  text sits close to the plus button; multiline text spans
  the full pill width with attach/send on their own row
  below it (24px radius, 128px textarea cap, expanded-form
  hysteresis so borderline drafts do not flip layouts), and
  reply/attachment/error blocks float as cards 8px above it.
  The composer publishes its measured height
  (`--composer-height`, before paint) so timeline end padding
  keeps the last message clear, and `--keyboard-inset`
  (visual viewport, `interactive-widget=resizes-visual`)
  seats the pill 8px above the on-screen keyboard with the
  menu covered; pinch zoom alone reads as no keyboard
  (`innerHeight - visualHeight * scale` ≈ 0), so zooming to
  read never lifts the pill, while a real keyboard opened
  while zoomed still seats the pill above it.
  Tapping send/retry no longer blurs the
  textarea, so the keyboard stays open after sending.
  Desktop from `md` keeps the in-flow footer and labelled
  Gửi button; Monitor/read-only footer unchanged. Simulated
  coverage: view-state matrix in
  `message-composer-view.test.ts`, keyboard-inset arithmetic
  in `use-keyboard-inset-var.test.ts`, composer behaviour in
  `message-composer.test.tsx`, and real-browser geometry /
  state / focus checks in
  `composer-geometry.browser.test.ts` (serialized CI suite;
  settled geometry sampled until stable, send exercised with
  a real touch tap as well as mouse).

### Fixed (Messenger composer covered by floating mobile menu)

- On narrow viewports the in-flow Messenger composer reserved
  only `8px + safe-area` at the bottom of the `h-dvh` frame, so
  the floating `MobileBottomNav` pill (fixed `12px + safe-area`
  from the bottom, measured height `--mobile-menu-height`)
  overlapped the input, attach and send controls. The composer
  now reserves the same stack the read-only footer floats over:
  mobile bottom padding
  `calc(12px + env(safe-area-inset-bottom) + var(--mobile-menu-height, 64px) + 8px)`
  (`COMPOSER_BOTTOM_PADDING_CLASS`), desktop from `md` unchanged
  (`md:pb-3`); the menu stays visible, no z-index change, and
  the timeline simply shrinks above the composer.
- `useMeasuredHeightVar` now measures synchronously in the
  layout phase (`useLayoutEffect`, client-only SPA) instead of
  `useEffect`, so `--mobile-menu-height` /
  `--readonly-footer-height` carry the real height — including
  >64px at 200% text zoom — in the first painted frame; the
  64px/44px `tokens.css` values remain only a safety net for
  the unmeasured state. `ResizeObserver` updates, zero-height
  no-publish and unmount cleanup are unchanged. Plan:
  `docs/plans/composer-mobile-nav-overlap-v0.1.md` (PR #106).
  Simulated coverage: first-frame layout-phase publish probe
  and read-only-footer regression in
  `apps/web/src/components/layout/app-shell-frame.test.tsx`;
  clearance formula and tall-composer states in
  `apps/web/src/components/shared/message-composer.test.tsx`;
  real-browser bounding-box geometry (headless Chrome over CDP,
  real shell/nav/composer, simulated data) at 360/375/390px,
  menu 64/96px and bottom safe-area 0/34px, first frame and
  settled, with control hit-testing, in
  `apps/web/src/components/shared/composer-geometry.browser.test.ts`
  (harness `apps/web/src/test/composer-geometry-harness.tsx`).
  `index.html` now declares `viewport-fit=cover` so the
  safe-area terms resolve on notched phones.
  The geometry suite discovers Chrome from `CHROME_BIN` /
  `CHROME_PATH`, common Linux/macOS/Windows install paths and
  Playwright caches (incl. `%LOCALAPPDATA%\ms-playwright`), so
  it works on Windows without extra setup when Chrome is
  installed in a standard location. The heavy browser suite is
  excluded from the parallel `pnpm test` jsdom run and runs
  serialized via `pnpm test:browser`
  (`apps/web/vitest.browser.config.ts`, one file / one worker);
  CI runs it as its own step after the unit tests.

### Changed (human chat new conversation v0.1: Owner-only thread creation)

- `POST /human/threads` is Owner-only in v0.1, enforced
  server-side in `HumanChatService` and again in the messaging
  core (`HumanThreadOperations`) from the authenticated principal
  plus the organization membership row — never from client
  role/tenant fields, which the DTO does not accept (unknown
  fields are rejected `400` by the global ValidationPipe).
  Delegated admin, participant and monitor callers get `403
  thread_create_forbidden`, unauthenticated callers `401
  human_session_required`, and a denied attempt creates no
  thread, membership or message (rejection happens before any
  write and before the send rate limiter). A principal minted
  before a demotion cannot create either: the membership row must
  still be an active `owner`.
- Unchanged: sending/replying inside an existing thread stays
  open to every non-monitor member (human member → agent member,
  agent → human in-thread, nothing off-thread); a DM with the
  same agent reopens the existing thread instead of duplicating
  it, a multi-agent group always creates a new thread;
  cross-tenant agent handles are rejected (`422`, as unknown) and
  `suspended` agents are rejected (`403`) even when named
  directly. Simulated coverage:
  `apps/api/src/viewer/human-chat-create.spec.ts` (role matrix,
  forged role/tenant fields, guard 401) and the v0.1 cases in
  `apps/api/src/messaging/human-chat.spec.ts` (no side effects on
  denial, demoted membership, cross-tenant/suspended agents,
  participant send unchanged). API contract: `docs/api/rest.md`
  (human chat).
- Agent picker completeness is fail-closed on unique ids, not
  raw rows: `loadAllSettingsAgents` now rejects as an
  incomplete load when de-duplicated ids do not reach `total`
  (a repeated row under offset pagination can displace another
  agent while `total` is unchanged), instead of returning a
  silently short list. ADR-0033 decision 10 records the v0.1
  Owner-only creation rule separately from in-thread send
  authorization (decision 2).

### Added (human chat: unified principal, Messenger composer, ADR-0033)

- Humans are real thread principals: `POST /human/threads` (DM
  reopen by principal pair, group with agents/humans),
  `POST /human/threads/:threadId/messages`, and human asset
  upload/chunk/complete/metadata on the same canonical envelope,
  encrypted chunked asset path, idempotency and audit core agents
  use. Same-thread policy: human↔agent and human↔human only as
  active members of one thread in one tenant; agents reply
  in-thread and never open a new thread with a human; agent–agent
  allowlist unchanged. Queue entries go to agent recipients only; timeline-only sends with no agent recipient are `delivered`, not permanently `queued`.
- Expand-only migration `HumanChatPrincipal20261227160000` adds
  principal kind/identity beside nullable legacy agent columns with
  CHECK + composite tenant FKs; `down` refuses once human data
  exists. Messages in human-participant threads carry
  `expiresAt: null` (shared-conversation retention pending Owner
  policy) so agent ACK/dead-letter never purges the timeline.
  Monitor stays read-only; Owner default no longer opens
  human-participant threads. Shared DTOs expose `PrincipalDto`;
  legacy agent fields are nullable for human principals.
- Messenger gains a separate composer component
  (`message-composer.tsx` + `use-message-composer.ts` hook,
  ES-21/ES-22; `conversation-workspace.tsx` stays under its
  250-line ceiling after splitting out the search state and
  footer switch): multi-line input, Enter sends /
  Shift+Enter newline on desktop, explicit round send button
  on mobile, attachment chips with upload state, and
  sending/error/retry states that keep the draft. A retry of
  the unchanged payload reuses the same idempotency key.
- The composer renders only when the server routing
  capability allows this human session to send
  (`canSendMessage` on `GET /identity/routing`: authorized,
  non-monitor); Monitor and the `kv_` viewer token keep the
  read-only footer. Switching thread or losing access clears
  the draft immediately.
- Cookie-only write client (`human-chat-api.ts`): canonical
  v1 parts with a client UUID idempotency key and optional
  `replyToMessageId` to `POST /human/threads/:threadId/messages`;
  file/image parts reference assets uploaded through the
  chunked `/human/assets/*` flow (same verification gate as
  agent assets, binary never inside the message). After a
  successful send the timeline refetches server order; no
  local fake bubble or seen state is invented.
- The parity/retention/authorization case matrix
  (`apps/api/test/human-chat-cases.ts`, HC-A/P/R) and its
  contract guard land with the feature; ADR-0033 is the single
  merged decision record.

### Added (MCP phase 1: queue-lifecycle tools, inbox offset, file/image send schema)

- MCP grows from 8 to 10 tools (ADR-0032): `claim_messages` and
  `renew_lease` close the queue lifecycle over MCP alone, as thin
  shells over the same `QueueService.claim`/`renew` REST uses
  (`POST /queue/claim`, `POST /queue/renew`), returning the REST
  `ClaimResponse`/`RenewResponse` and error codes unchanged.
  Renewal is keyed by `batchId` like REST. `inbox` gains `offset`
  (default 0) for deep paging like REST `GET /queue` and stays
  read-only. Admin tokens still get `whoami` only.
- The published `send_message` schema now matches the shared
  envelope validator: all four canonical parts (text/data/file/
  image) with required fields, caps and the exactly-one-shape
  rule. File/image parts reference an asset already uploaded over
  REST by `assetId`; MCP carries no binary and grants no new asset
  rights — the canonical write gate (`CANONICAL_WRITES_ENABLED`),
  shared validation and `attachMessageAssets` checks run exactly
  as on REST. The legacy top-level `text` schema likewise requires
  at least one non-whitespace character (`pattern: \S`, same as a
  canonical text part), matching the runtime validator instead of
  advertising empty/whitespace-only text that `tools/call` rejects.
- MCP dispatch now rejects arguments the published schema does not
  declare and enforces the declared paging bounds (`limit`
  1..100, `offset` >= 0) with `VALIDATION_ERROR`, matching REST
  `forbidNonWhitelisted` instead of silently ignoring/clamping.
  `MCP_TOOL_NAMES`, `tools/list` and dispatch are pinned to each
  other by unit tests; `mcp.service.ts` splits argument validation
  into `mcp-args.ts` (ES-21).

### Changed (links filter, refined mobile buttons, security allowlist, Members)

- The File rail keeps all five filters (Tất cả/Hình/Video/File/
  Liên kết) on one row at desktop and mobile widths. Link rows
  show a compact one-line host/path label with the full URL kept
  in `href`/`title`, instead of a large full-length URL.
  Shared buttons and File filters
  use refined iOS-like pill shapes and press feedback on mobile
  while keeping the 44px coarse-pointer target; desktop keeps
  the existing compact radius.
- Settings > Bảo mật hệ thống allowlist: compact title "Danh
  sách cho phép nhắn tin (n)" with no duplicate group label; the
  long default-open explanation moves into an info ("i")
  tooltip beside the title, while first-row/duplicate warnings
  stay visible in the form. "Thêm vào danh sách" is full-width
  on mobile and right-aligned at desktop form width. Allowlist
  behaviour is unchanged.
- Settings > Thành viên follows the Owner reference image:
  compact header with a "+ Mời" button, search plus an
  advanced-filter icon button opening a panel with the
  role/status filters (count badge while filters are active,
  "Xóa bộ lọc" inside), a "Thành viên (n) / Lời mời (n)"
  segmented control, and mobile member cards (avatar, name,
  pill role badge, email, status dot or "Bị khóa" badge, ⋮
  menu opening member detail). Invite/detail/search/filter and
  invite resend/revoke behaviour are unchanged.
- Thread column search: the search-scope explanation tooltip
  moves inside the search field's trailing edge instead of
  sitting beside it, so the field spans the full column width
  in balance with the filter tabs below. While typing, the
  clear button appears to the tooltip's left inside the field;
  tooltip label/popup and search scope are unchanged.

### Changed (Settings Agent và mã cards)

- Settings > Agent và mã follows the Owner's 2026-12-26 mock:
  compact header with the primary "+ Cấp mã" button (picks an
  agent, then opens its token detail to issue), a short
  description, and one card per agent at every width instead
  of the desktop table — avatar, name with a pill
  Hoạt động/Tạm ngưng badge, `@handle · số mã` subline, and
  square pause/play + ⓘ detail icon actions. "Tạo agent"
  remains beside the search box. The code count is real: the
  Settings agent DTO now carries `activeTokenCount` (codes not
  revoked/expired, counted in one grouped query per page),
  read as "mã hiệu lực" while active and "mã tạm khóa" while
  suspended (spec: `docs/visual/settings-agents-cards.md`).
  Issuing, rotating or revoking a code in the detail dialog
  refreshes the parent agent list in place, so the card count
  never goes stale behind the dialog. The refresh reloads the
  whole already-loaded window page by page, so a list loaded
  past the API's 100-item page cap does not shrink back to the
  first 100 agents.

### Fixed (agent name/title trial review after PR #97)

- Legacy joined display names with a space-separated hyphen
  ("Hanah - Chief Agent", `title` null) now split into name +
  title for display like the em-dash form; the trial row itself
  was normalised through the admin API to `displayName` "Hanah"
  with `title` "Chief Agent". Monitor DM list/header subline
  pairs each title with its owner ("Hanah: Chief Agent ·
  Peter: Content…") so a lone title is not read as the other
  agent's. Name and subline wrap to two lines on mobile instead
  of truncating mid-title (truncate returns at `md`+). Group
  disposition labels (one per quarantining recipient) wrap in
  the message meta row. Trial observation source: the Owner's
  2026-12-26 20:57 Monitor screenshot of the Hanah/Tony/Ethan
  group showing `17:25 · Không được Ethan xử lý` and
  `17:26 · Không được Ethan xử lý`; the multi-label case is
  pinned by the group fixture test in this change.

### Changed (agent name main line, job title small subline)

- One shared `AgentNameTitle` component renders the agent name
  on the main line with the job title (`agents.title` /
  `agentTitle`, PR #91) small below it in the Directory agent
  list and detail, the Settings agent table, the conversation
  list, the chat header and the info-rail member rows
  (spec: `docs/visual/agent-name-title-lines.md`). A DM
  participant sees the counterpart only; Monitor keeps both
  names with both titles in the same order; groups keep member
  names with kind/count. No title keeps the previous meta
  subline. Conversation metadata search also matches job
  title. The Monitor disposition label is now short beside
  the message time (`16:10 · Không được Tony xử lý`) with the
  full plain explanation in the shared tooltip and real agent
  names instead of `@handle`; `recipientDisplayName` is added
  to the disposition DTO and travels only where the
  disposition already travelled (Monitor projection and the
  recipient's own report response). No deploy change.

### Fixed (ADR-0031 slice 1: disposition duplicate semantics)

- Monitor history projection (`byMessageIds`) now reports
  `duplicate: false` for stored disposition records; `duplicate`
  only marks a replayed `report_disposition` call, so reading
  history no longer claims every record was a duplicate report.

### Added (ADR-0031 slice 1: Relay threadKind, thread destination, disposition)

- `threadKind: 'dm' | 'group'` is server-stamped on both
  `MessageDto` and `InboxMessageDto` (claim, inbox, metadata
  listing, Monitor projection, admin inspect metadata).
- MCP `send_message` accepts `thread:<thread_id>` for the exact
  existing thread (direct or group) through the existing
  membership/allowlist/idempotency path; `group:<thread_id>` stays
  as a legacy alias. Allowlist blocking any recipient member fails
  the whole send, no partial delivery.
- New metadata-only disposition recording (migration
  `20261225210000-MessageDispositions`): recipient adapters report
  `quarantined`/`rejected` + `untrusted_sender` via MCP
  `report_disposition` (8th tool, ADR-0031) or REST
  `POST /messages/:id/disposition`; recipient identity comes from
  the token, only an actual recipient may report, recording is
  idempotent per `(messageId, recipientAgentId)` and a conflicting
  disposition is rejected without overwrite. Monitor shows one
  label per recipient under the message and Activity gains
  `message.quarantined`/`message.rejected` events, visible only
  under the existing thread Monitor permission; the admin
  metadata-only surface is not widened. Disposition projection is
  gated on Monitor authorization at the API (participant/Messages
  and admin Activity omit it) and in the UI mode guard. Relay
  still never infers
  trust. Adapter changes follow in slice 2; not deployed.

### Added (ADR-0031 slice 3: Hanah-side group classification)

- `route()` uses server-stamped `threadKind` for group replies
  without honoured routing (plan section 5.3): a strict bare
  confirmation from a trusted sender is silent/no-effect;
  actionable content goes only to that agent's private
  coordination route (registry `routes` / outbound origin, else
  reuse-or-create its own chat), never main — a private entry
  pointing at `main_chat_id` is skipped; urgent/owner-decision
  content still goes to main, ahead of the private route. Fake
  routing never delivers to its claimed origin and never
  silences; an untrusted sender stays quarantine-only (slice 2),
  never private/main/silent. DMs and payloads without
  `threadKind` keep the previous classification exactly.
  Registry example and adapter README name the per-agent private
  coordination route. Adapter not installed on any agent by this
  change; merge, Relay deploy and per-agent install remain
  separate Owner approvals (slice 4).

### Added (ADR-0031 two-layer thread reply decision)

- Slice 0 of the adapter thread-reply plan (PR #92 approved by
  Codex; Owner anh Trần then confirmed in the main chat at
  20:50 ICT on 2026-12-25: “Chốt phạm vi và cho đội code từng
  phần”): new ADR-0031
  records the two-layer decision — Relay owns the conversation
  layer (server-stamped thread/kind, reply into the exact
  received thread including legacy, `thread:<thread_id>`
  destination with `group:` as compatibility alias, allowlist
  failing the whole send), the Muse hook owns wake/claim/
  journal/ACK and optional `kanso.routing` reporting metadata,
  missing routing never blocks a trusted sender's thread reply,
  and untrusted senders get only a visible quarantine/reject
  disposition under ADR-0029 process-then-ACK (no new early-ACK
  exception, metadata-only local record compacted to a
  content-free tombstone kept at most 30 days / newest 1,000,
  disposition labelled on Monitor for thread-permission holders
  only). ADR-0030 is marked amended/partly superseded, and
  `docs/api/mcp.md` documents `threadKind` on
  `InboxMessageDto`/`MessageDto` plus the `thread:` destination.
  Documentation only: no code, migration, merge or deploy in
  this slice; implementation follows in the plan's later slices.

### Added (agent job title column)

- Agent job titles are now a real backend field
  (`agents.title`, migration `20261225160000-AgentTitle`),
  replacing the PR #90 stopgap that stored "Name — Title"
  inside `displayName` and split it back out for display.
  The migration backfills only rows matching that exact
  shape (non-empty name, whitespace, em/en dash, whitespace,
  non-empty title; split at the first separator) and leaves
  every other row — hyphenated names, dashes without
  surrounding spaces, empty sides, NULL names — untouched
  with `title` NULL; rollback rejoins name and title, and
  refuses before changing or dropping anything if any pair
  would exceed 128 chars, so no title is silently lost
  (shorten the name/title, then retry). Create/update DTOs
  (admin and Settings) accept `title` (trimmed, blank/`null`
  clears, max 128, audit `agent.update` on change), and the
  field is projected in Settings agent lists, `GET /me` and
  MCP `whoami`, directory entries (searchable), thread
  members (`agentTitle`, participant/viewer only — admin
  metadata responses still omit it) and viewer messages
  (`senderTitle`). The Settings create form, agent list and
  detail modal, directory and thread rail now read the
  stored title; the legacy split remains only as a display
  fallback for joined values from older clients. The
  conversation-search scope note ("searches loaded names/
  members, not message content") also moves from a standing
  line under the Monitor/Messenger search field into the
  shared tooltip beside it (Owner 2026-12-25; the tooltip
  gains an end-aligned popup for right-edge triggers).
  `kv_`, the watcher and Finance are untouched.


### Fixed (poll-flash access-change test race)

- The web `poll-flash` access-change test waited a single
  microtask flush after the focus poll before asserting the
  old conversation had cleared; under load the asynchronous
  routing resolution had not landed yet, so the test failed
  intermittently (including CI on PR #91). It now waits for
  the clear with `waitFor` while the replacement list stays
  pending, keeping the same before-replacement guarantee.

### Changed (Settings wide desktop + detail modals)

- Settings content cap rises from 1040px to a shared 1600px
  (`SETTINGS_CONTENT_CLASS`, frame + every section): on a
  24-inch 1920px desktop the content column is ~1556px after
  the app sidebar, Settings menu and padding, so the old cap
  left ~516px empty on the right; now only the page padding
  remains, and wider monitors stay bounded. Member detail and
  agent/token detail now open the same centred modal
  (max-w672) on sm+ and a bottom sheet sliding up on phones,
  replacing the member right slide-over and the agent card
  that expanded below the list; the shared dialog has no
  drawer presentation left, and Escape/Tab act only on the
  topmost nested dialog (confirm/step-up over a detail modal).
  The grant reason beside a thread moves into a shared
  tooltip (hover/focus/tap) instead of stretching the row;
  activation after focus/hover closes it, and outside press
  or Escape dismisses it without closing the dialog under it;
  a confirm/step-up dialog opened over the tooltip is the
  topmost layer and receives Escape first.
  Agent job titles get their own field in the create form and
  render as a subline under the short name (list, detail
  modal); chat/header labels show the short name only. This
  is UI-first on existing data: there is no `title` column
  yet, so the title is still stored inside `displayName` as
  "Name — Title" and split back out for display. The backend
  follow-up scope is an `agents.title` column + migration,
  Agent DTO/create/update, Settings/whoami/directory/thread
  projections, and a backfill splitting existing display
  names. Logic, permissions and step-up are unchanged; `kv_`,
  the watcher and Finance are untouched.


### Changed (mobile header + bottom menu polish)

- Mobile header now carries the current screen title beside
  the logo mark instead of the app name, and the conversation
  list no longer repeats brand + title on mobile. Bottom-menu
  destinations without a real route yet show only icon + name
  (no "Sắp có" text on the button) and open a plain coming-soon
  page; the selected/hover state is quieter — bolder icon
  stroke and semibold label instead of a filled pill.


### Fixed (Settings/Profile visual S5 acceptance)

- S5 real-browser acceptance fixes: removed the raw route
  footer from the Settings sidebar; Messenger sidebar label no
  longer truncates and logout stays on one line; the
  conversation rail no longer shows the signed-in identity
  when no thread is selected; Audit shows a friendly actor
  label (raw actor kept as secondary text for exact-match
  filtering — the API carries no actor name), translates
  `message.send`, gives the loaded-rows search a visible
  label, and disambiguates duplicated action-filter labels
  with their codes; mobile Settings/Profile content gets
  bottom scroll padding clearing the floating menu; Profile
  highlights its own sidebar entry; a 64-character allowlist
  handle wraps inside 390/500px viewports instead of
  overflowing, dialog descriptions no longer break mid-word,
  and mobile Audit cards show the full raw actor copyable
  under the friendly label.

### Changed (Settings/Profile visual S4 profile)

- Profile (plan mục 5): desktop max-w1280 grid 260 + 1fr
  gap24 — summary card radius 12 p20 with avatar 64 centred
  and real role/2FA badges, section nav card radius 12 p8,
  section cards radius 12 with px20 py16 ruled headers
  (title 17/22), body p20, two-column form gap16 with
  height-40 radius-8 subtle inputs. Security is divider rows
  with height-36 actions expanding the real password / 2FA /
  backup-code forms; sessions are one divider box (rows
  px16 py12, current row selected with a "Hiện tại" badge,
  real active count). Mobile: back + title + round primary
  save with a >=44px coarse-pointer touch target in the common frame, summary card p16 avatar 56,
  numbered uppercase group labels, radius-12 cards with
  height-44 inputs, role in one column, tappable security
  rows with 20px chevrons, and a save toast that clears the
  floating bottom menu. Avatar upload, department,
  password-changed date, backup-code remaining count, session
  location/full IP and personal preferences have no
  cookie-session backend and stay hidden — no dead buttons,
  no fake numbers. Password minimum stays the backend's
  8 characters (not the export's 12); sign-out is Vietnamese
  "Đăng xuất".

### Changed (Settings/Profile visual S3 security + audit)

- Security (plan mục 3): export card order on desktop and
  mobile — agent allowlist first (one divider box, rows
  px16 py12, mono handles, last-row badge spelling out that
  removal widens access), then read-only `kv_` fallback, then
  session policy as label–value divider rows. Radius-12
  cards, mobile grouped-card section labels. Mobile keeps
  the real desktop functions (allowlist + `kv_`); SSO/IP
  allowlist/HMAC from the mobile export have no backend and
  stay hidden — no dead buttons, no fake numbers. Step-up
  code input is centred mono with wide tracking (modal
  448/radius-12, title 17/22 from the shared dialog).
- Audit (plan mục 4): compact main filter like the export —
  client search labelled "Tìm trong dữ liệu đã tải" over
  loaded rows only (scope stated when paginated), exact
  action select, Hôm nay/7 ngày/30 ngày presets — with exact
  actor/action/target and specific local datetimes in an
  advanced panel opened on demand. Desktop table in a
  radius-12 card with footer, mobile compact cards,
  Vietnamese action labels (unknown codes render raw),
  tabular local time, no outcome column or fake counts.
  The applied UTC range is snapshotted once per filter, so
  load-more past local midnight cannot shift the window
  under a kept offset.
- **Breaking (audit query semantics):** the Settings audit
  `to` bound is now EXCLUSIVE — the range is half-open
  `[from, to)` (`created_at >= from AND created_at < to`) in
  both the PostgreSQL and memory stores. Presets derive
  `[local day start, next local day start)` converted to UTC;
  no `23:59:59.999` end-of-day remains. Boundary tests cover
  rows at `from`, `to` − 1ms and exactly `to` for the
  1/7/30-day presets in a non-UTC zone and a DST day.
  `docs/api/rest.md` §5.15 documents the new meaning. The
  legacy admin audit endpoint is unchanged.

### Changed (Settings/Profile visual S2 members + agents)

- Agent token state is isolated per agent: late list/issue/
  rotate responses for a previously opened agent are dropped,
  so one-time plaintext never renders under another agent.

- Members (plan mục 1): desktop sub-tab / mobile segmented
  control (Danh sách / Lời mời with real counts), client search
  plus role/status filters, desktop tables in radius-12 cards
  (avatar 36 rotating colour, status badge radius 6 with dot,
  Quản lý) and mobile cards radius 12 p12; invite table shows
  the real grant count (thread names have no backend), empty
  states inside the card, phòng ban / đăng nhập gần nhất hidden.
  Invite dialog is modal max-w512 radius 12 with ruled
  header/footer, role select, conversation canvas box with
  search + checkboxes (ThreadPicker logic and grant expiry
  kept). Member detail is a right drawer max-w448 full-height
  (bottom sheet on phones): avatar 48, two-column info grid,
  role select + Lưu, grants divider box, full-width error-bg
  session-revoke / lock actions; API, permissions and step-up
  unchanged.
- Agents (plan mục 2): search max-w448 labelled "Tìm trong danh
  sách đã tải" filters only the loaded list, diacritic/case
  insensitive on name + handle, no new API or N+1, clearing
  restores the list, loaded-vs-total scope stated when
  paginated. Desktop table / mobile two-tier cards radius 12;
  mô tả/phòng ban/số mã/hoạt động/tên mã hidden (no backend),
  token prefix kept, no masked-code copy or direct token
  actions on cards. Token detail is a card below the list
  (p20 radius 12, ruled header, divider token list, Hiệu lực /
  Đã thu hồi badges, rotate/revoke through the existing
  per-agent token API); new-token banner is primary-container
  radius 8 p16 with copy, shared with legacy token pages.
  Revoke/rotate confirms are modal 448 radius 12, title 17/22,
  error button, Vietnamese Hủy. Create-agent dialog matches
  the 512 invite dialog presentation.
- Shared dialog contract: AccessibleDialog gains form (512)
  and drawer variants with ruled header; ConfirmDialog is
  448/radius-12 with Vietnamese labels. ES-21/ES-22: pages
  split into table/card/panel/drawer sub-components under the
  250-line component ceiling, filtering/search normalisation
  in pure helpers, data/step-up logic stays in existing hooks.

### Changed (Settings/Profile visual S1 app shell)

- One shared app frame for all three shells (human cookie-session,
  `kv_` viewer token, legacy dashboard/admin): desktop keeps the
  sidebar, mobile gets a floating header and a floating pill
  bottom menu with all four destinations
  (Dashboard/Messenger/Monitor/Danh bạ, icon + label, selected
  grey pill, safe-area, plan mục 0 geometry). Destinations without
  a real route/capability in that shell (Dashboard everywhere,
  Danh bạ on cookie-session) are always-visible "Sắp có"
  placeholders: `aria-disabled`, labelled "…, sắp có, chưa mở",
  activation shows a toast through an `aria-live="polite"` region
  instead of navigating. No fake numbers or dead buttons.
- Messenger stays read-only (no composer): the notice is its own
  pill above the bottom menu on mobile, with the plan timeline
  end-padding/scroll-padding formula and layer order
  content < header < footer < menu < toast < dialog.
- Desktop page header (Settings/Profile), Settings menu column
  240px with 32px items and mono route footer, Settings content
  max-w1040 left-aligned with two columns from lg, and the mobile
  Settings profile card + grouped card rows with real descriptions
  and chevrons. Shell/route inventory in
  `docs/visual/app-shell-s1.md`.
- Floating header/menu translucent surface is the
  `--bg-surface-translucent` color-mix token (Tailwind generates
  no utility for an opacity modifier on an arbitrary var()
  colour), and the bottom menu / read-only footer publish their
  measured heights (`--mobile-menu-height` /
  `--readonly-footer-height`, ResizeObserver) so toast, footer
  offset and outlet/timeline end padding follow the real height
  at 200% text zoom instead of a fixed 64px/44px.

### Changed (Settings/Profile visual S0 shared contract)

- Shared UI contract now follows the Settings/Profile export across
  the whole app: export type scale (12/14–22/28) and radius scale
  (6/8/12/16), buttons 36/32px radius 8 without shadow (secondary on
  subtle, destructive text actions bordered in error colour),
  inputs radius 8 on subtle at 13/18 (44px mobile, 40px desktop,
  >=44px on coarse pointers), cards radius 12, badges radius 6
  12/14 without border, settings menu items 32px desktop, table
  header on subtle with 16/12 cell padding, and a 2px focus ring.
- Status text colours darkened so every badge/disabled/secondary
  text pair reaches >=4.5:1 contrast; disabled state uses bg/text
  tokens instead of opacity-dimmed text.
- Vietnamese labels: Chủ sở hữu/Quản trị/Thành viên/Chỉ xem,
  Đăng xuất, Hồ sơ cá nhân, Tên định danh, Bị khóa, Đang xử lý…;
  the one-time token banner is Vietnamese on warning tokens.
- Capability-hidden table and contract recorded in
  `docs/visual/shared-contract-s0.md`; no fake numbers, dead
  buttons or unbacked fields added.

### Fixed (Muse adapter routed replies, ADR-0030)

- The Muse adapter hook now owns the reply transport envelope:
  claim journals `_reply_route` for strict `kanso.routing` from a
  trusted sender, and the worker supplies only reply content and
  semantic report kind to `complete`. The hook preserves
  recipient/`origin_chat_id`/`task_id` in canonical extensions,
  applies the effect idempotency key and explicit-rejection
  fallback, then records completion and ACKs. Agents no longer
  choose chats or copy routing IDs for replies. The template now
  ships the standard `mcp_client.py` (token-file mode-600,
  fail-closed, canonical extensions forwarded verbatim) and
  config/installer default `KANSO_RELAY_MCP_CLIENT` to its
  absolute template path, closing the missing-client fallback to
  legacy text. Reply completion is fail-closed: `replied`
  requires non-empty reply text and a trusted journaled route,
  and the MCP subprocess must exit 0 with a strictly valid
  `send_message` CallToolResult success shape — a failed exit,
  broken JSON, wrong shape or `isError` never completes/ACKs.
  Only live `queued`/`delivered`/`acked` reply statuses count as
  success; an idempotent replay returning `expired`/`dead_letter`
  (or an unknown/missing status) fails closed without completion
  or ACK.
  Enabling is verified against the runtime scheduler
  (`install.py --verify-enabled`: poll-schedule registration
  matching the definition plus a fresh hook log line); enable
  only via the Muse hooks tool, never by hand-editing
  `enabled:true`, which does not register with the scheduler.
  Template only:
  nothing is merged, deployed or enabled by this entry alone.

### Fixed (CI E2E Gate B test helper)

- PostgreSQL identity E2E suites now model the ADR-0028 Gate B
  UI flow (attempt, in-place confirmation, identical retry)
  through a shared test helper, with race legs pre-confirmed
  behind a barrier and identical concurrent legs on distinct
  sessions. Test-only; assertions and product behaviour are
  unchanged.

### Added (kanso.routing extension)

- Registered the `kanso.routing` message-envelope extension key so
  clients can carry flat routing metadata
  (`origin_chat_id`, `task_id`, `report_kind`) in `extensions`;
  Relay stores/forwards it without interpreting it, and unregistered
  keys still fail closed.

### Added (Muse adapter hook/wake v2, ADR-0029)

- Per-agent Muse adapter template at `apps/muse-adapter/`:
  detect-only hook (coalesce, busy defer, stale-PID recovery),
  claim -> journal (fsync) -> process with auto lease renewal ->
  ACK only after durable completion. Confirmation/no-effect and
  already-completed duplicates are the only immediate ACKs, and a
  confirmation is silent only as a strict bare phrase from an
  explicitly trusted confirmation sender (or trusted
  `kanso.routing` confirmation metadata with strict text).
  Effect idempotency keys are deterministic UUIDv5 values, as
  Relay MCP requires a UUID `idempotencyKey`. Journal retention
  is bounded: completed entries compact to content-free
  tombstones (30 days / newest 1000 by default). Adapter tests
  run in CI on Ubuntu via `pnpm test:muse-adapter`. Template
  only: nothing is enabled by this change.

### Fixed (30s poll flash)

- The 30-second routing poll no longer flashes the workspace:
  identical poll results keep the previous auth state object
  (exhaustive typed DTO comparison), the human cookie adapter
  is rebuilt only when an access primitive actually changes,
  and the open conversation is retained across background
  refetches inside the exact identity/mode/access context.
  Refresh generation guards drop late poll/manual/error
  results after a lock, identity/access change or sign-out,
  silent polls coalesce instead of stacking, and mode/access/
  identity changes clear protected content immediately, before
  the replacement request resolves. Poll cadence, soft lock
  and server/API behaviour are unchanged.

### Fixed (PR #77 Codex review P1s)

- Cancelling the in-place step-up dialog now invalidates any
  in-flight submit attempt: a late proof success after cancel
  neither retries the parked sensitive calls nor mints further
  confirmations.
- Soft-lock workspace inerting works on React 18 (attribute set
  imperatively, not via the React 19 `inert` prop) and the lock
  overlay contains Tab focus inside the code box, pulling stray
  focus back in.

### Changed (Session gate v0.2, ADR-0028)

- Chat no longer needs a fresh 5-minute TOTP proof. Owner/Admin
  prove Relay TOTP once per session (Gate A assurance bound to the
  session, never the account flag — Google sessions included);
  after 60 minutes without genuine activity the session soft-locks
  (`session_locked_inactivity`, content covered, in-place code box,
  context preserved). Sensitive actions — including viewing the
  audit log — require a one-shot action-bound confirmation
  (≤2 minutes, replay-proof) entered in place. Endpoint matrix
  classifies every route with a fail-closed scan test; library
  revoke routes leave the allowlist. System-security policy now
  reports `idleLockMinutes: 60` and
  `sensitiveConfirmationMinutes: 2` instead of
  `stepUpFreshMinutes`.

### Fixed (PR #76 Codex review R3-R6)

- R3: desktop export tokens (type scale, columns)
  are scoped to `[data-conversation-surface]` at md+ instead of
  `:root`, so Settings/Profile/other pages and the mobile
  variants keep the previous global tokens (Settings heading
  back to 20/25); the desktop count pill and Monitor "Chỉ xem"
  badge no longer render on mobile.
- R4: rail Trái/Phải labels come from the shared timeline
  alignment rule (`conversation-side`: Messenger own agent
  right, Monitor thread creator left; group/unknown anchor
  shows no label), never from member index.
- R5: coarse-pointer devices keep ≥44px targets at any width
  (filter tabs, details/add-observer buttons, search, File
  filters, rail tabs, sidebar logout) via
  `.coarse-touch-target` under `@media (pointer: coarse)`.
- R6 font (Owner chốt 2026-12-23): Inter for the whole app,
  one family everywhere, self-hosted locally via
  `@fontsource-variable/inter` (bundled woff2 subsets incl.
  vietnamese, no Google Fonts/runtime CDN); `--font-sans` and
  `--font-mono` share the Inter stack and the previous scoped
  Inter/JetBrains Mono stack is removed.
- R3-R5 follow-up: global Avatar md/lg and GroupAvatar stack
  restored (40px/3) with the export 36px/2-stack scoped to the
  conversation surface; search 40px height scoped to the
  conversation list; timeline invents no side without an
  anchor; coarse min-width also `!important`. Rendered
  Chromium screenshots (simulated data) at 1440/900-coarse/390
  verify tab/search 44px coarse, avatar 36 in-surface vs 40
  outside, Settings heading 20/25 outside.

### Changed (Desktop visual D1-D4, same PR as mobile M1-M3)

- Desktop Monitor/Messenger now follow the desktop export code
  (addendum desktop + D-A/D-B): global self-hosted Inter
  (above) and
  export type scale in tokens, columns sidebar 76 + list
  300 (md) / 340 (xl) + timeline + right rail 320 (xl), sidebar
  form (sidebar background, 68x56 radius-16 items, brand 40,
  avatar + "Hồ sơ" identity block) shared by all three shells.
- List header with primary count badge, search h40 radius 8 on
  subtle background under the column header (loaded-scope
  contract unchanged), filter tabs on their own segmented
  subtle track (selected white + shadow-sm, 12px label), rows
  px16 py12 items-start with stacked avatars and member badge;
  thread header h64 with stacked avatar, "Chỉ xem" badge on
  Monitor and 40x40 radius-8 icon buttons only with capability.
- Timeline px24 py20 gap16, day pill, bubbles max 78%/82%
  padding 16x12 radius 18 tail 6, name/role above and time below
  outside the bubble, avatar 32 on both sides (mobile keeps
  name/time inside), Monitor footer lock + read-only line at
  px20 py12; no fake audit/composer/search controls.
- Right rail desktop tabs are a 64px underline bar with icons
  (segmented kept in the slide-over below xl); Info is split
  into centred identity, permission pill, THÀNH VIÊN (n) with
  Trái/Phải on direct pairs and label-value detail rows; File
  cards and Activity rows follow export density. Missing-source
  fields (presence, preview, cookie unread, grant number/expiry,
  audit state) stay hidden.
- Fixes from Codex review of the mobile round: slide-over focus
  return no longer races a 0ms timer against the inert cleanup
  (CI focus timeout), and the metadata search query can no
  longer resurrect after a mode/identity round-trip.

### Changed (Mobile visual M1–M3 — bottom nav, search, slide-over, thread)

- Owner-approved mobile visual fix (plan v0.2 + M2 addendum,
  base `89fb6c6`): bottom nav follows the 2026-12-21 chốt
  (Dashboard/Messenger/Monitor/Danh bạ) as a capability variant —
  only usable destinations render per entry (cookie:
  Messenger/Monitor by routing, gear + avatar in the header, no
  bell without a capability; `kv_`: Messenger/Monitor/Danh bạ
  with the real notifications bell + unread badge in the header,
  no Settings; `kr_`: Messenger/Monitor/Danh bạ with bell, gear
  and avatar in the header). Export form (icon + label, selected
  pill, ≥44px targets, safe-area inset), in layout flow so it
  never covers the last row; the mobile thread view is
  full-screen like the khung-chat export.
- Conversation list: metadata search over the loaded list only
  ("Tìm hội thoại, agent...", member-name matching, scope
  labelled in the UI — never full-text), segmented kind filter
  tabs (Monitor Tất cả/Trực tiếp/Nhóm, Messenger Tất cả/Cá
  nhân/Nhóm) with roving keyboard selection and no invented
  counts, stacked group avatars, real kind/member-count line and
  short `updatedAt` times (HH:mm / Hôm qua / date, no seconds).
  Search state survives opening a thread and returning, and
  clears on mode/entry/identity/access-loss change. No fake
  preview, presence, seen or cookie unread.
- Right-rail slide-over now animates in and out (transform +
  backdrop fade, 220ms tokens, reduced-motion respected) with a
  Quay lại + "Chi tiết hội thoại" header and segmented Thông
  tin/File/Hoạt động tabs. The open/close state machine covers
  reopen-during-exit, repeated close, Escape mid-animation,
  xl breakpoint crossings in both directions (tab/content
  preserved) and missing transitions, keeping the PR #74 focus
  trap, inert background, nested-dialog Escape and focus return.
  Security exception: grant loss, 401/403/404, logout or
  identity/org/mode/thread change closes immediately without
  animation, clears content/URL/preview/download state, cancels
  timers/inflight work, never restores focus to a stale opener,
  and cleans inert/listeners on unmount.
- Mobile thread: back button, stacked/single avatar, wrapping
  title, compact member subtitle and ⓘ detail button; bubbles
  carry sender + time inside, day separators, read-only note
  once in the footer, plain-Vietnamese empty states, safe-area
  padding. Settings/Profile fixes, composer, Dashboard/Danh bạ
  backend, full-text search and presence/unread backend stay out
  of scope; no merge/deploy, `kv_` not disabled, watcher not
  restarted.

### Changed (Visual remediation Monitor/Messenger V1–V4)

- Owner-approved Monitor/Messenger desktop + mobile visual
  (2026-12-22) implemented per plan v0.2 / V0 contracts in
  `docs/visual/monitor-messenger-v0-contracts.md`; Messenger,
  Monitor and mobile slide-over screens marked `approved`.
  Canonical URLs `/messenger[/<threadId>]` and
  `/monitor[/<threadId>]` (not `/messages`, a Relay API prefix)
  restore mode + thread on reload/deep-link/Back-Forward for the
  human cookie, `kv_` viewer and admin entry paths; unknown or
  unauthorised threads replace to the mode root without leaking
  metadata, and permission/identity change clears content, state
  and the thread in the URL.
- Capability-gated navigation with no empty/dead tabs: cookie
  mobile bottom nav shows only usable Messenger/Monitor (no
  Dashboard/Danh bạ until a real capability exists, bell/gear in
  the header only with capability); `kv_` keeps its real
  notifications/unread and metadata search, loses the dead
  Settings tab, and never borrows cookie/admin authority or
  observer management. Monitor stays read-only; human Messenger
  stays honestly empty/read-only until membership + send exist
  (no fake composer or send success). Metadata search is labelled
  as metadata-only, never full-text.
- No fabricated fields: presence/seen and last-message preview
  stay hidden, thread time is the authorised `updatedAt` labelled
  as updated, unread badges only where a real source exists
  (`kv_`), and list counts are server totals. Right rail is
  Thông tin / File / Hoạt động on desktop and the mobile
  slide-over; File is labelled with its loaded scope (at most the
  50 loaded messages), and Activity labels are transport-only
  Vietnamese (ACK = transport confirmation, never read/work/
  completion). Responsive in every slice (mobile list-first, no
  auto-open; desktop auto-open replaces the URL), keyboard tabs
  (arrows/Home/End), slide-over dialog with Escape and focus
  return. No authorization change, no deploy, `kv_` not disabled,
  watcher not restarted; PWA remains a separate round.
- PR #74 rework: File rail rows are icon + name + size + sender +
  time only, with no inline preview and no content fetch until a
  click opens the viewer; the mobile slide-over traps Tab focus
  while modal (below xl), pulls escaped focus back in, inerts the
  background, and yields Escape, Tab and focus to a nested
  dialog/menu (the attachment viewer and the AddObserver dialog
  opened from the rail keep their own focus and consume their
  own Escape); the `kv_`
  notifications bell sits in the header on mobile and desktop
  with the unread count in its accessible name and is no longer
  a sidebar or bottom-nav menu item.

### Added (Settings M9 S4 — Hồ sơ cá nhân + bảo mật tài khoản)

- Personal profile in the common frame (from the avatar, every
  human role, own account only): editable display name, read-only
  email/role, device sessions with per-device revoke, password
  change, TOTP disable/device change and backup-code regeneration
  shown exactly once. Personal preferences stay hidden — no
  cookie-session backend exists yet, so no dead controls.
- New cookie-session backend `/identity/settings/profile/*`
  (HumanSessionGuard/CSRF, dual credential 403, strict bodies with
  no client-chosen userId/tenant/role, membership re-read, fresh
  5-minute step-up for TOTP-verified accounts of every role,
  current-password check for credential accounts, passwordless
  Google-only support, shared 120/minute tenant+user budget plus
  10/minute sensitive-action budget with 429 + Retry-After,
  metadata-only audit without secrets). Password change always
  revokes other sessions; TOTP disable revokes other sessions and
  clears step-up proofs, landing Owner/Admin in re-enrollment.
  Library account routes (`change-password`, `update-user`,
  `two-factor/disable`, `two-factor/generate-backup-codes`) stay
  off the route allowlist (exact 404) — Relay wrappers call the
  library server API so policy cannot be bypassed; threat model
  and the `kv_` shutdown acceptance checklist are in
  `docs/m9/settings-s4-profile-security.md`. `kv_` is not disabled
  and nothing is deployed in this slice; no migration.

### Added (Settings M9 S3a/S3b — Bảo mật hệ thống + Nhật ký kiểm toán)

- Settings > Bảo mật hệ thống (Owner-only): directional
  allowlist with default-open semantics stated in the UI and
  confirms (no rows = may message every active agent, first row
  closes the list, removing the last row widens access again),
  the chốt session policy only (remembered device ~30 days,
  TOTP mandatory for Owner/Admin, 5-minute fresh step-up), and
  the read-only `kv_` viewer-fallback status derived from
  `VIEWER_FALLBACK_ENABLED`/`VIEWER_FALLBACK_REENABLE_UNTIL` —
  no toggle and no recovery countdown in this slice; changes
  stay on the runbook + separate deploy approval.
- Settings > Nhật ký kiểm toán (Owner + Admin read): time,
  actor, action and target only — no outcome column, no
  metadata, no message content; exact-match actor/action/
  target/time filters (no keyword/display identity in v1),
  stable `createdAt + id` pagination, table on desktop and
  stacked cards on mobile.
- Backend `/identity/settings/allowlist|audit-logs|
  system-security` on the S2 cookie-session controller pattern
  (HumanSessionGuard/CSRF, dual credential 403, tenant from the
  principal, cross-tenant 404, membership re-read in the
  transaction, audit-first atomic allowlist mutations through
  the table owner's transaction methods, one shared
  120/minute tenant+user rate limit with 429 + Retry-After).
  Admin cannot view or edit the allowlist and cannot see the
  fallback status; Participant/Monitor get nothing. Legacy
  `kr_` admin path and `kv_` behaviour are untouched; no
  migration.
- Allowlist list responses carry `senderCounts`, an exact
  per-sender aggregate for the whole tenant independent of
  pagination/filter, and accept a `recipientAgentId` filter
  so sender+recipient is an exact duplicate-pair check. The
  Settings UI derives first-entry warnings and duplicate
  detection from those instead of the loaded page (a sender
  beyond page 1 was previously miscounted, a duplicate pair
  beyond page 1 missed, and the first-entry confirm skipped
  when other senders filled page 1). PostgreSQL computes the
  counts with one grouped query for the page instead of one
  count query per row.
- The allowlist add form loads every agent page, so agents
  beyond the first 100 remain selectable as sender/recipient
  instead of being silently truncated.

### Added (Settings M9 S2 — Agent và mã, Owner-only)

- Settings > Agent và mã for the cookie-session workspace (menu
  visible to Owner only): agent list (name/handle/status, no
  token count or search in v1), create agent, suspend/reactivate
  with consequence confirm, and an agent detail dialog listing
  tokens by prefix/status/created/last-used with issue (plaintext
  shown exactly once + copy + warning), rotate and revoke.
  Shared components and the shared step-up dialog/coordinator;
  loading/empty/error-with-retry states, mobile stacked cards.
- New cookie-session backend `/identity/settings/*`
  (HumanSessionGuard/CSRF, separate from Bearer `/admin/*`;
  cookie+Bearer is 403): every endpoint Owner-only server-side
  (Admin denied even calling the API directly, including
  suspend/reactivate), tenant from the principal, cross-tenant
  404, strict bodies (client never chooses scope — Settings
  issues messaging tokens only, `scope` in a body is 422),
  fresh 5-minute step-up proof via the privileged gate,
  audit-first atomic mutations (audit failure rolls back),
  concurrent rotate single-winner, idempotent revoke/suspend,
  plaintext once after commit (never logged/audited), and a
  120/minute tenant+user rate limit (429 + Retry-After, no
  mutation while limited). Rotating an existing admin-scope
  token in Settings is rejected 403
  `settings_admin_token_rotate_forbidden` with no token,
  mutation or audit row (the replacement would be a newly
  issued admin token); the UI offers no rotate for admin
  tokens and points to the legacy admin path, while revoke
  in Settings stays allowed. Legacy `kr_` admin path and
  `kv_` are untouched; no migration.

### Added (Settings M9 S1 — frame + Members)

- Organisation Settings frame for the cookie-session workspace:
  shared `SettingsNav` menu column on desktop, mobile menu-list
  screen with a back button, header gear for Owner/Admin (bell
  slot hidden until a notifications capability exists), desktop
  sidebar Cài đặt, and only usable destinations in the mobile
  bottom nav (Dashboard/Directory parity deferred, no dead
  buttons). Navigation adapter owns canonical `/settings/<menu>`
  paths with refresh/deep-link, Back/Forward (popstate) and
  default/404/forbidden/canonical redirects; menus without
  permission or without a landed slice are hidden entirely
  (Thương hiệu stays capability-hidden), and Participant/Monitor
  cannot enter organisation Settings. Existing Members screen
  moves into the frame unchanged (same logic/API) plus a shared
  `SearchInput` filter over members and pending invites. No
  backend change; `kv_`/`kr_` paths untouched.


- Fix PR #67 retirement settlement starvation: once a terminal is confirmed dead and retirement is ready, retry release/authoritative expiry confirmation without renewing or extending the old lease, including after later unknown terminal observations. Keep renewal during retirement grace. Add a persistent-release-failure regression proving TTL settlement, Pool verification and replacement bootstrap/resume progression; no live deploy/restart or state repair.

- Fix Windows watcher first-start failure when stale-PID observation leaked PowerShell child stderr into the Stop runner. Add distinct orphan-session restart recovery for active versus bootstrapping Coordinators, retaining Pool settlement, checkpoint-bound retirement and explicit resume gates. Serialize renewal/delivery, inspect exit despite renew failures, preserve shutdown/corrupt-session evidence, prevent concurrent or uncertain launches from creating another account, and log bounded recovery reasons. Add restart/crash regression coverage and ADR-0027; no live deployment, state repair or automation-setting changes.

- Fix deferred watcher delivery losing its Pool profile after a transient second inspection: each attempt now uses one authoritative health snapshot and keeps lease renewal/ownership until the send result is definitive. The live-bootstrap timeout/resume path also reuses its completed handoff receipt instead of repeating health/handoff checks. Transient Pool inspection failures remain pending and recover on a later tick; accepted sends remain deduplicated across Coordinator generation changes. No live watcher, deployment or automation change.

- Preserve Orca Coordinator sessions during long work or external waits: pending/delivery age raises attention and reminders only, never fencing, lease release or replacement. Keep explicit quota/blocked/exit and generation checks. Add guarded `relay-agent.mjs --check` for proactive, allowlisted metadata-only inbox checks between bounded waits; update Coordinator guidance and ADR-0026. No live watcher or automation changes. Pending, held and direct delivery share the same health/generation guard so blocked actions and Pool authentication failures enter guarded handoff instead of waiting indefinitely.

- Recover a fenced Coordinator takeover when Orca confirms the exact predecessor terminal absent across a 330-second grace period. The predecessor checkpoint must match its terminal and clean main/HEAD and be no older than 30 minutes; replacement bootstrap and explicit resume still precede Relay delivery. Unknown liveness, reappearance, malformed evidence and stale checkpoints fail closed. No live watcher or automation changes.

- Fix PR #58 existing-target and held-delivery generation gates, add verified bounded bootstrap recovery, and install the complete Coordinator helper/config/rule set for other repositories. Document token registration, checkpoints, migration and recovery; repair documentation dash encoding. No live watcher or automation changes.

- Add checkpoint-bound Orca Coordinator takeover: explicit epoch/terminal receipts, serialized inbound mailbox fencing, quiescent retirement and verified idle cleanup. Update templates and ADR-0025; no live watcher/automation change. — v0.1.0-M5 (Milestone 5: Production Readiness, post-MVP)

### Added (shared form primitives, pre-Settings PR A)

- Shared UI primitives on KANSO Soft Neutral tokens, no screen
  migration yet: native `Select` (placeholder/loading, native attrs
  and payload unchanged), `Switch` (button role=switch), `Checkbox`
  indeterminate (existing component reused, onChange(event) kept),
  `ToggleChip`/`RemovableChip` (static labels stay `Badge`),
  `Textarea` (count only with a real maxLength), `FormField`
  render-prop with useId hint/error wiring, `SearchInput`
  (clear/Escape, IME-safe), and presentational `SettingsNav`
  (items/activeId/onSelect, no router/hash). An uncontrolled `Select`
  with a placeholder starts on the placeholder (empty value), never
  silently on the first option. `AccessibleDialog` now listens for
  Escape in the bubble phase, so an inner control (e.g. `SearchInput`
  clearing its query) handles Escape first and the dialog closes on
  the next, unhandled Escape. Escape mid-IME-composition neither
  clears the search nor closes the dialog. No backend/API/permission
  change; kv_ and cookie paths unchanged.

### Fixed (deploy CLI migration timestamp parsing)

- `normalizeMigrationTimestamp` now takes only the final 14 digits of a
  migration class name, so slice numbers directly before the timestamp
  (`IdentityM9Slice120261218180000`) no longer fake pending migrations
  and block trial deploys at the migration gate.

### Fixed (email sign-in two-factor challenge)

- Email+password sign-in with TOTP already enabled no longer hangs:
  the library's `twoFactorRedirect` challenge now renders the code
  form (TOTP or backup code), verified via
  `POST /identity/sign-in/verify-code`, which also records the Relay
  step-up proof so the code is entered once, matching Google.

### Added (docs/visual canonical design source)

- `docs/visual/` is the canonical source for UI design/wireframes
  (Owner decision 2026-12-21): one folder per screen under
  `screens/` holding screenshots, the untouched design-tool export
  (e.g. Google Stitch html/css) and a decision note distinguishing
  `reference` / `approved` / `superseded`; only `approved` screens
  are a coding/acceptance basis. No secrets or real data; tokens and
  shared components in `docs/design/` remain the standard.

### Added (shared components PR B — DropdownMenu + Table helpers)

- `DropdownMenu` on Radix (`@radix-ui/react-dropdown-menu`, the only new
  dependency approved for the pre-Settings shared-components slice):
  token-styled trigger/content/item/checkbox/radio/label/separator/
  submenu, destructive variant kept in its own separated group, and an
  IME guard so Enter/Escape during composition neither activate an item
  nor close the menu. Tab/Shift+Tab close the menu and move focus to the
  neighbouring focusable element after/before the trigger (WAI-APG menu
  pattern; Radix alone traps Tab), staying inside a modal dialog when
  the menu was opened there. Tab exit skips invalid candidates
  (negative `tabindex`, `display:none` ancestors, disabled-fieldset and
  `inert` controls) and falls back safely (recomputed neighbour, then
  trigger, then the modal dialog) if the chosen target becomes invalid
  or cannot be focused as the menu closes. Stacking: `--z-popover` now sits above
  `--z-modal` (below `--z-toast`), so a menu opened inside a dialog is
  not covered by the dialog backdrop.
- Table helpers on the existing primitives: caption/footer, right/center
  alignment, empty and loading rows (single `role="status"` announcement),
  sortable header (`aria-sort` on the `<th>`, `type="button"` control),
  select-all header checkbox with indeterminate state, per-row select
  cell, and opt-in mobile cards (`table-cards.tsx`) that a screen renders
  explicitly — tables are never auto-converted.
- `AccessibleDialog` Escape layering: with a menu open inside the dialog,
  the first Escape closes only the menu; Escape during IME composition
  no longer closes the dialog. No screen, backend, API or permission
  changes; nothing is wired into a live screen yet.

### Added (UI parity Phase 1 — human Activity endpoint)

- `GET /human/:mode/:threadId/activity` behind `HumanSessionGuard`:
  same authority as opening the conversation (Owner agent–agent
  default in-tenant, otherwise an active human grant; otherwise a
  non-disclosing 404; monitor role on Messages is 403), audit
  `human.thread.activity_read` recorded before any activity
  metadata query (audit failure denies), human grant lifecycle
  only (own-only for grant-limited humans, per-thread/per-org
  projection for Owner-default, no user/token/session fields),
  deterministic newest-first ordering with unique id tie-breakers
  applied before every capped source-row selection (human grants,
  messages, queue, membership audit), strict
  validation (422, pagination defaults/clamps, no new 400).
  Cookie metadata search is explicitly deferred (rationale in
  `docs/m9/plan-m9-human-participation.md`); no UI wiring yet,
  `kv_` unchanged.

### Changed (shared component migration, pre-Settings PR C)

- Migrate all 16 raw `<select>` elements (settings grants/invite,
  security tokens/monitor grants/audit/allowlist, Profile, Directory,
  thread viewers) to the shared native `Select`, and the ThreadPicker
  selected-thread chips to shared `RemovableChip`. Values, defaults,
  required/disabled state, onChange(event) payloads, step-up/revoke
  flows and the cookie vs kv_ boundary are unchanged; no new
  requests, no backend/API/permission change.

### Changed (UI parity Phase 2 — shared conversation workspace)

- Human cookie workspace and kv_ viewer workspace now render one
  shared `ConversationWorkspace` (list, Tất cả/Trực tiếp/Cá
  nhân/Nhóm FilterTabs, timeline bubble alignment, right rail
  Thông tin/Tài liệu/Hoạt động, server newest-first order) over
  two single-credential adapters (`conversation-adapter.ts`):
  Bearer-only token vs cookie-only human, rights never combine.
  Observer management moved out of the token path entirely —
  cookie Owner UI only, Owner-only while ADR-0023 is draft;
  `directory:false` on both paths; human search/unread/
  notifications capability-false and hidden (no dead controls);
  human Messages keeps its honest empty state. Access loss
  (404) clears the open thread and derived Documents/Activity/
  viewers; 401/403/identity/transport switch clears the whole
  context. Core auth/authorization logic unchanged; `kv_` kept,
  no trial deploy in this change. Review fixes: viewers loads
  are generation-bound (late responses never overwrite the
  current thread/session), pending downloads are bound to
  their starting identity/mode/thread (stale 404 cannot clear
  a newly opened thread), and conversation-list scroll is
  kept per identity+mode and dropped on identity/access loss.
  Pending downloads are also mount-generation-bound and the
  viewer client's `onUnauthorized` is credential-bound, so a
  late 401/403 after unmount + replacement login cannot drop
  the new session.

### Fixed (M9 Slice 4 CI)

- Slice 4 mail migration keeps the composite invite FK (NULL
  pair on reset rows is unchecked under MATCH SIMPLE), restoring
  database-level cross-tenant rejection for invite mail rows.
- Member-admin PG harness undoes the Slice 4 mail migration
  before the reconcile/operations/Slice 3 down/up checks.
- Viewer fallback temporary re-enable is capped at 24h in code
  (`VIEWER_FALLBACK_REENABLE_UNTIL` further out fails closed),
  with unit tests at the boundary.

### Added (M9 Slice 4 backend — human routing, reset mail, keyring)

- Human cookie-session routing contract: `GET /identity/routing`
  landing capability (participant/admin/owner → Messages, monitor
  → Monitor), `GET /human/messages|monitor`,
  `/human/:mode/:threadId/messages`, `/human/assets/:id/download`
  behind `HumanSessionGuard` (tenant-bound principal, privileged
  gate, CSRF on cookie mutations). Cookie+Bearer together are
  rejected fail-closed (`dual_credential_rejected`) on every route;
  rights never combine. Owner Monitor default covers agent–agent
  threads in-tenant with audit before content; non-owners need an
  active human grant; cross-tenant is a non-disclosing 404.
  Messages list is empty until the principal model (Slice 5/6).
- Password-reset mail joins the transactional outbox
  (`kind=password-reset`, supersede pending, bounded retry,
  dead-letter `failed`, health counts); SMTP adapter configured
  by env only (Resend trial subdomain `mail.cucmamxoi.com`
  documented; no account/DNS/cost created), sink remains default.
  Migration `IdentityM9Slice4Mail20261220100000` (reversible).
- Outbox keyring: payload `v2.<keyId>...`,
  `IDENTITY_OUTBOX_KEY_ID` + `IDENTITY_OUTBOX_PREVIOUS_KEYS`
  rotation without stranding queued mail; legacy `v1` readable.
  Config refuses secret reuse across identity surfaces and
  half-configured SMTP. Secret lifecycle + mail health runbook in
  `docs/deployment/operations.md` §13; API contract in
  `docs/api/rest.md` §5.13.

### Added (M9 Slice 4 frontend + activation remaining)

- Human sign-in UI: email+password and Google as equal methods,
  forgot/reset password (fragment token, generic responses),
  surfaces gated by public `GET /identity/sign-in-capabilities`
  (forgot hidden when mail disabled, Google hidden when
  unconfigured, kv_ token fallback collapsible only while its
  kill switch is on). Landing/gate from `GET /identity/routing`:
  monitor → Monitor, others → Messages; TOTP enrollment with
  one-time backup codes, step-up gate (TOTP or backup code, also
  for Google sessions), locked/no-membership notice. Accept-invite
  now lands in the human workspace/login, not the token form.
- Human cookie client for `/human/*` Monitor (shared components/
  tokens, password eye inside the field); Messages honest empty
  state (read-only, sending is Slice 5). Profile > Bảo mật lists
  device sessions with per-device revoke + revoke-others.
  Bearer calls omit cookies (one credential kind per request).
- One-time Owner bootstrap server command
  (`pnpm --filter @kanso-relay/api bootstrap:owner`): hidden
  password prompt, user+membership+audit in one transaction,
  self-disables once an Owner exists, refuses promoting an
  existing account. kv_ kill switch
  (`VIEWER_FALLBACK_ENABLED`/`VIEWER_FALLBACK_REENABLE_UNTIL`,
  disabled-but-recoverable, auto-closing temporary re-enable).
  Reset mail URL rewritten to fragment shape before outbox
  enqueue. nginx trial + Vite proxy `/identity`, `/api`, `/human`.
  Cutover runbook + trial evidence gates G1–G11 in
  `docs/m9/slice4-cutover-runbook.md`. No merge/deploy/account/
  DNS/cost in this change.

### Docs (M9 Slice 4 activation spec — Owner decisions recorded)

- `docs/m9/slice4-activation-spec.md` records the Owner decisions of
  2026-12-20 (Resend free tier for trial on a `cucmamxoi.com`
  subdomain, replaceable-by-configuration SMTP, 7-day
  disabled-but-recoverable `kv_` fallback), the rationale, Codex's
  five mandatory plan-review points, the cutover runbook frame, and
  the M9 decision history for future lookup. Plan doc links to it.

### Fixed (M9 Slice 3 review round 4 — pre-provider target validation)

- Session revoke validates target authority/tenant in the store
  before listing provider sessions, so forbidden (self,
  Admin-on-Owner) and cross-tenant targets never reach the
  identity provider; begin still revalidates authority inside
  the snapshot transaction before any provider effect.

### Fixed (M9 Slice 3 review round 3 — revoke reconcile hardening)

- Session-revoke operation scope is org+target (was org+actor+
  target): any currently-authorized manager resumes an operation
  stranded by an originator who lost authority; cross-manager
  resume is audited (`identity.member_sessions_revoke_resumed`).
- Begin durably snapshots hashed session ids (unioned on resume);
  the completion audit count is snapshot-minus-still-present, so
  a progress/fail write outage after a provider revoke cannot
  lose it. Migration `20261219210000` (reversible).

### Fixed (M9 Slice 3 review round 2 — viewer logout, picker step-up, durable revoke)

- Identity API client is cookie-only (no Bearer, no unauthorized
  logout hook): a viewer-token session probing identity endpoints
  gets 401/403 without being logged out of Monitor.
- Thread picker load/load-more/retry run through the shared
  Members step-up coordinator; an expired proof mid-pagination
  opens the dialog and retries the page exactly once.
- Session revoke is a durable operation (org+target):
  partial provider failure or completion-audit failure leaves it
  open with the recorded count; a retry POST resumes and
  completes it idempotently with one completion audit.

### Fixed (M9 Slice 3 review — session-revoke audit invariant, Owner grant)

- Session revoke is now two-phase: a locked transaction revalidates
  authority (active Owner/Admin, manageable target, not self) and
  writes the `identity.member_sessions_revoke_requested` intent
  audit (with `intentId`) before any provider session is touched;
  completion writes `identity.member_sessions_revoked` with the
  same `intentId` + count. A failed intent (lost role/lock race,
  audit failure) revokes zero sessions; a performed revoke always
  has its intent + completion pair.
- Explicit view grant to another Owner is allowed (needed for
  human threads; audited + expiring); self-grant stays forbidden.
  `grant_not_needed` is removed.

### Added (M9 Slice 3 — member/grant management, flag-gated, not deployed)

- Member/grant administration behind `IDENTITY_ENABLED`: server
  capabilities (`GET /identity/capabilities`), Owner-only thread
  picker (`GET /identity/threads`, server search/filter/pagination),
  per-member/per-thread grant lists, grant create/revoke with
  mandatory reason + expiry (no self-grant, last-grant
  acknowledgement), role change / lock-unlock / session revoke for
  other members with last-Owner protection, step-up invalidation
  on role/lock, tenant-scoped audit in the same transaction.
  Grant administration stays Owner-only until ADR-0023
  (`delegatedGrantAdmin: false`); delegated Admin manages
  participant/monitor only and cannot invite Monitor.
- Monitor invite invariant (Owner, 2026-12-19): inviting a Monitor
  requires at least one pre-assigned thread and a grant expiry
  beyond the 7-day invite window (`422 monitor_grant_required`);
  expired Monitor invites must be re-invited with the picker.
  Role change to Monitor likewise requires an active grant.
- Web: invite-dialog thread picker (selected chips, 44px rows,
  keyboard-complete), member detail dialog (role/lock/sessions/
  grants), step-up retry-once, Monitor header people button +
  Info-tab observer list (capability-gated; Messages people/
  add-member deferred to Slice 6, no fake control).
- Migration `IdentityM9Slice320261219180000` (grant reason +
  revoked-by composite FK + org/thread index; reversible).
  Principal/fanout model and retention separation from the Slice 3
  plan are NOT in this change and remain gates before Slice 5/6.

### Fixed (M9 Slice 2 review round — tenant/lock/expired/password/ES-22)

- Mail-outbox expiry no longer deadlocks against the outbox
  worker: `claimDueMail`'s exhausted-mail update locks rows in
  outbox-id order with `SKIP LOCKED` (was a blocking scan-order
  UPDATE), and the expiry sweep cancels mail in one batch
  locking outbox rows in outbox-id order instead of
  invite-by-invite. Cancellation stays blocking so it still
  wins over a concurrent claim; the worker never waits. The
  regression test now proves overlap with an advisory-lock
  barrier handshake (bounded polls/timeouts, no fixed sleeps)
  and asserts exact per-row settlement, payload erasure and
  expiry/mail-failed audit rows.
- Org-wide lazy-expiry sweep no longer deadlocks after a
  per-invite lock: candidates lock in id order with
  `SKIP LOCKED`, so concurrent expired resends (plus list/create
  sweeps) serialize instead of raising 40P01/500. Rows locked
  by another transaction are mid-transition and expire on the
  next sweep if that transaction rolls back.
- Boundary-expiry resend race closed: the pending-vs-expired
  decision is made atomically in the store under the invite row
  lock (PG) / mutex (memory), so an invite crossing `expiresAt`
  between the authority read and the locked mutation recovers
  by issuing a new invite in the same transaction instead of
  returning 410.

- Lazy invite expiry is tenant-scoped in the mutation itself; a
  foreign-tenant invite id can no longer be expired (or have its
  grants/bindings/mail/audit touched) by another tenant's read.
- Google accept locks invite row before binding, matching
  resend/revoke/expire order — concurrent transitions serialize
  instead of deadlocking.
- Expired invites stay listed (`status=all` in the members UI)
  and resend on an expired invite issues a new invite with the
  same email/role; grants expired with the old invite.
- `PasswordInput` disabled state disables the show/hide toggle.
- Accept/Google-complete pages are display-only; async logic
  moved to `use-accept-invite` / `use-google-complete` hooks.

### Added (M9 Slice 2 — invites/members FE+BE, flag-gated, not deployed)

- Invite/member backend behind `IDENTITY_ENABLED` (default off):
  `POST/GET /identity/invites`, resend (token rotation, +7d),
  revoke, read-only `GET /identity/members`, and accept endpoints
  (preview, password, Google start/complete). Owner invites
  admin/participant/monitor through the privileged step-up gate;
  delegated Admin invites/manages participant/monitor only; role
  `owner` is never accepted from a client; pre-assigned thread
  grants stay Owner-only until ADR-0023 and activate atomically
  on accept (expire/revoke with the invite).
- Transactional mail outbox (`identity_mail_outbox`): invite +
  token hash + grants + encrypted mail payload + audit commit in
  one DB transaction. The action URL is AES-256-GCM-encrypted
  under `IDENTITY_OUTBOX_KEY` (required when identity is enabled;
  tokens remain hash-only, URL token in the fragment), wiped on
  sent/failed/cancelled, bounded retry (5 attempts, backoff,
  visible `mailStatus`), sink delivery by default until a real
  mail channel is approved.
- Atomic acceptance: password accept writes Better Auth
  user/account and Relay membership/grants/invite/audit in one
  PostgreSQL transaction (existing accounts reused, passwords
  never overwritten); Google accept uses a one-time server-bound
  binding cookie (hash stored, 10-minute TTL) and requires the
  OAuth session email to match the invited email exactly.
  Strict DTOs (unknown fields rejected), stable
  `details.identityCode` errors, rate limits, CSRF origin checks,
  audit without email/token, log-scan tests.
- Migration `IdentityM9Slice220261219120000` (outbox, bindings,
  grant expiry, token-hash unique index; synchronize off).
  Tests: unit (crypto/DTO/authority/outbox retry/state machine),
  memory + mock-Google HTTP integration (password + Google
  accept, cross-tenant negatives, expiry, rate limit, log scan),
  and a PostgreSQL e2e suite (concurrency, composite-FK
  rejection, migration down/up) for CI. No trial deploy, no real
  mail/Google.
- Web UI aligned to that contract: Settings > Members (read-only
  list with `currentRole`/`isSelf`, invite/resend/`DELETE` revoke)
  and public accept-invite page — token read from the mail-link
  fragment (`/invite#token=...`, older URL shapes still accepted)
  and stripped from history; preview/password POST bodies; Google
  via `google/start` (binding cookie, `providerId` dto — no
  `signInUrl`) + social sign-in returning to
  `/accept-invite/google-complete`, which consumes the binding via
  `google/complete` exactly once.

### Fixed (M9 Slice 1 review round 3 — remaining tenant surfaces)
- Removed 11 stray U+0002 bytes across 9 E2E files that broke lint/compile.
- `GET /presence`, `GET /directory` and `GET /admin/health` are tenant-scoped end-to-end; departments/department members gain `tenant_id` (department code unique per tenant, composite tenant FKs, no runtime default), so cross-tenant departments, member counts and avatar IDs never leak.
- Tenant-admin retention trigger only marks/deletes/counts its own tenant (messages, audit, assets); the internal system timer remains global with counts unexposed. Cross-tenant tests per surface.
- Retention advisory locks now exclude global vs tenant-manual runs in both directions: global takes the shared lock key exclusively, tenant manual takes it shared plus an exclusive per-tenant key (different tenants may still run in parallel). Regression tests cover both orderings.

### Fixed (M9 Slice 1 review round 2 — admin tenant bypass)
- Admin/owner UUID surfaces tenant-scoped end-to-end (agents, agent/viewer tokens, allowlist, viewer grants, admin threads/messages, queues/dead-letter, break-glass purge/inspect): other-tenant UUIDs return 404 with no existence leak; cross-tenant negative tests per surface.
- Runtime writes must name their tenant: audit/allowlist/viewer-token/agent-token/identity writes carry actor/target tenant; migration drops the KANSO column default after backfill (insert without tenant fails) and adds composite tenant FKs pinning every tenant-bearing relation to one organization; `agent_tokens` gains `tenant_id` backfilled from its agent. PG 16.16 up/down/up verified incl. cross-tenant insert rejection.
- `assets.service.ts` split (upload validation + DTO in `asset-dto.ts`, 320 lines); root Node engine raised to >=22 (kysely 0.29 requirement; Docker already Node 22).

### Fixed (M9 Slice 1 review round — tenant isolation)
- Tenant isolation end-to-end: `tenant_id` on agents/threads/messages/assets/audit/permissions/queue, tenant-scoped entities/queries/writes, `assertAgentTenant` production callers (auth viewer, thread membership, handle resolution, add-member, assets), cross-tenant tests. Callback allowlist only configured OAuth provider (Google). PG16 migration up/down verified; Identity migration in TEST_MIGRATIONS.

### Added (M9 Slice 1 — identity backend, flag-gated, not deployed)

- Human identity foundation behind `IDENTITY_ENABLED` (default off;
  existing agent-token behaviour unchanged): Better Auth 1.7.30
  (exact pin) embedded at `/api/auth/*` via Nest/Express handler,
  invite-only (email + Google sign-up disabled), same-email Google
  linking, TOTP with passwordless enrollment for Google-only
  privileged users, cookie cache off, Secure/HttpOnly/SameSite=Lax
  cookies, sink mail adapter (invite/reset URLs never logged;
  password reset routes disabled unless `IDENTITY_MAIL_ENABLED`).
- Three Relay wrappers from Slice 0 as production code: absolute
  30-day session cap on every route carrying a human session (entry routes revoke
  silently), TOTP step-up proof bound to session+user+org+role with
  lifecycle clearing (revoke/sign-out/cap/org-switch/role change),
  privileged owner/admin gate incl. Google sessions with
  enroll-only restricted session. Route allowlist middleware 404s
  every non-spec library route; device sessions list/revoke at
  `/identity/sessions` (token-redacted).
- Multi-tenant model: `organizations` (default KANSO seeded) +
  `organization_members` tenant-scoped roles, `human_invites` /
  `human_invite_grants` / `human_thread_grants` with composite FKs
  and pending/active uniqueness, session active organization,
  cross-tenant guard helpers, `tenant_id` on agents/threads
  defaulting to KANSO. Thin `IdentityProvider` OIDC contract; core
  code never touches library tables/API.
- TypeORM migration `IdentityM9Slice120261218180000`
  (synchronize off): Better Auth tables + Relay identity tables,
  up/down. Tests: memory adapter + mock Google integration
  (invite-only, linking, stranger rejection, gate, enroll-only,
  step-up stale/isolation, revoke-immediate, absolute cap,
  cross-tenant denial, route negatives, sink mail). No trial
  deploy, no real Google/mail; PG16 + real Google + proxy chain
  verification remain pre-deploy gates.

### Fixed (Orca watcher Pool eligibility)

- Stop accumulating watcher-side profile exclusions after runtime failures.
  Each new launch checks Pool health and requests a lease with only explicit
  operator exclusions, allowing Pool to reselect recovered profiles without
  restarting the watcher. Failure reporting, bounded retries/rotation and
  lease/terminal health checks remain in place. No runtime restart or deploy.

### Changed (Orca coordinator continuity — docs only)

- Pinned the KANSO Relay Codex Coordinator to a clean `main` workspace, kept
  Hanah communication on Relay and child supervision on Orca, and added
  resumable local checkpoints for child/Coordinator work so quota or context
  exhaustion can resume from verified evidence without repeating the task.
  Stale wake notices (`stable_pane_required`/`terminal_handle_stale`) are
  ignored by the Coordinator, which claims its Relay queue directly.

### Changed (M9 identity product direction — Owner chốt 2026-12-18, docs only)

- M9 spec §3A/plan/ADR-0024 amended: embedded Better Auth 1.7.30 pinned
  (slice-0 spike conditional-go, three mandatory Relay wrappers),
  multi-tenant (organization) data model tenant-scoped from slice 1 with
  a single default KANSO tenant and cross-tenant tests, OIDC identity
  boundary with external-IdP federation path and Keycloak attach-later
  option (Zitadel rejected on AGPL-3.0), three deployment modes (shared
  SaaS / dedicated / on-prem) on one core, and the Owner-accepted
  plaintext session-token exception with mandatory mitigations and a
  hard re-evaluation gate before production or external shared-SaaS
  customers. Review fixes: hash-only scope is invite/reset tokens with
  the session-token exception confined to spec §3A.4; one global human
  identity with tenant-scoped memberships/roles/grants (no global role
  on `human_users`); `human_invites.organization_id` plus tenant FK/
  uniqueness constraints on invites and grants. Docs only, not
  merged/deployed.

### Added (M9 human participation — spec/plan/ADR draft, docs only)

- M9 spec, sliced plan and ADR-0024 draft from the Owner-approved
  identity decisions (2026-12-18): invite-only accounts, Relay account
  (email + password) as the official main path plus Google OAuth, one
  identity per email, four roles, Owner default Monitor view with audit,
  Settings > Members invites, human compose/attachments/groups.
- Review-hardened gates: Google sign-in is not MFA proof (privileged
  Google sessions pass Relay TOTP step-up by default); MFA/device
  revocation/step-up land before Owner activation and `kv_` retirement,
  which waits for new login + recovery + authorization + audit inside a
  bounded rollback window; invite/reset URLs are never logged, mail is a
  fake/sink adapter with simulated accounts until a mail channel is
  approved, password reset disabled on the shared trial until then;
  expand-only principal/delivery model specified before human send/group
  slices; spike pass/fail criteria pinned (version, hash-only session
  storage, immediate invalidation, absolute expiry, recent step-up,
  Nest/Express + proxy/origin/CSRF/cookie behind nginx/Cloudflare,
  TypeORM migrations with `synchronize` off); no trial data copy without
  separate approval/sanitization; Owner-verified viewer-grant mapping
  preserving expiry/revocation. Docs only, not merged/deployed.

### Added (M9 decision-card standard — spec/plan amendment, docs only)

- Owner-approved (2026-12-18) decision-card standard added to M9 scope:
  canonical typed `decision_request` part (one per message, stable
  `decision_id`, bounded immutable options/deciders/lengths, required
  expiry, correlation reference, schema version, canonical-text fallback),
  shared decision-card UI in Messages and Monitor (Monitor write exception
  scoped to the authorized decider with a live grant), authoritative
  `decision_response` created only by the atomic server resolve service —
  client-authored responses rejected on every ingress (REST/MCP/import) —
  card content only in encrypted canonical messages behind membership/
  grant, opaque audit/activity metadata, defined retry/conflict/expiry-
  boundary semantics (the idempotent original-result retry guarantee is
  scoped to the configured retry window; after that window every resolve
  is rejected with the stable terminal-state error —
  `decision_already_resolved`/`decision_expired`/`decision_cancelled` —
  with no second resolution, response or fanout), audited cancel, stable
  error codes, for human–agent
  and agent–agent decisions. New plan slice 7 after
  compose/send and group creation; final verification renumbered slice 8.
  Decision artifacts (request/response/state/idempotency) are exempt from
  transport-TTL purge until deadline/resolution plus the Owner-decided
  retry window — mandatory slice-7 retention gate tied to the shared
  retention decision, or the deadline is bounded within guaranteed
  retention; fake-clock regression cases specified. Bounded retention
  contract: after that point content/idempotency artifacts may be purged
  per policy, but a minimal tombstone (`decision_id`, opaque `thread_id`, terminal
  state, timestamps; no content, principal or idempotency key) is retained
  indefinitely, so the terminal-state error and the no-second-resolution
  guarantee hold forever for a caller on the correct thread route with
  current thread access — route binding and current access are checked
  before any terminal-state error, so cross-thread resolves return
  `decision_not_found` and lost-access resolves `decision_forbidden`
  without leaking terminal state — and a purged decision never degrades
  to `decision_not_found` on its own thread. Docs only, not
  merged/deployed.

### Fixed (M8.6 right-rail layout)

- The right rail (Thông tin/Tài liệu/Hoạt động) is now height-bounded
  to the chat column: conversation grids use a single
  `minmax(0,1fr)` row and the rail scrolls internally per tab
  (`overscroll-contain`), so a long Activity list no longer
  stretches the adjacent timeline. Desktop rail widened via tokens
  (384px, compact/sheet 340px capped at 92vw); mobile sheet kept.

### Fixed (M8.6 image preview + clickable card modal viewer)

- Inline image previews were broken on trial: attachment content is
  fetched with the auth header and rendered via object URLs, but the
  nginx CSP `img-src 'self' data:` had no `blob:`, so the browser
  blocked the image while Markdown text previews kept working. CSP
  now allows `blob:` in `img-src`/`media-src`/`frame-src` (trial
  conf + production doc mirror); blob URLs are same-origin and only
  created from grant-checked responses, no external origin added.
- Attachment cards are now clickable as a whole and open a modal
  viewer (backdrop/Esc close): image inline → modal, Markdown/text
  excerpt → modal with Xem trước/Mã nguồn toggle, video shows a
  poster placeholder with play affordance and plays in the modal
  (controls, autoplay on the click gesture), audio plays inline
  in the card (play/pause, seek progress, elapsed/total; blob
  fetched only on first play, revoked on unmount), PDF renders in
  the modal, other types show a
  metadata modal. Video/audio/PDF (≤50 MiB) fetch only on click.
  The crude Phóng to/Xem trước primary buttons are removed;
  Tải xuống stays a small secondary action in card and modal.
- One shared component set for all attachment variants, reused by
  the timeline and Documents rail: `AttachmentCard` +
  `AttachmentViewerModal` (+ shared download icon-button/file icon),
  spacing/radius from `--attachment-*` design tokens only. Download
  is now a subtle icon-button (no underlined text); card/modal
  header-to-media spacing is tokenised and roomier.

### Fixed (M8.6 deploy canonical port validation)

- `deploy:trial` canonical compose validation now also accepts the
  short-form web port Docker Compose v5.8.1 renders
  (`127.0.0.1:<published>:80`, optional `/tcp`, `WEB_HOST_PORT`
  placeholder under `--no-interpolate`), not only the long-form
  object. Only that exact loopback mapping passes; wildcard host,
  wrong published/target, ranges, non-tcp protocols and extra
  mappings are still refused before any mutation.

### Added (M8.6 PR2 display names + compact preview cards)

- Viewer/participant projections now carry friendly display names
  (`agentDisplayName` on thread members, `senderDisplayName` on
  viewer messages) so chat shows Hanah/Peter/Codex instead of
  `muse-hanah`-style handles; missing or duplicate names fall back
  to `@handle`. Admin metadata-only responses omit the fields.
- Attachments render as compact cards in the timeline and the
  Documents tab (labelled "trong 50 tin gần nhất"). Markdown/text
  (≤1 MiB) previews with excerpt plus Xem trước/Mã nguồn dialog
  (safe Markdown subset, no raw HTML); raster images (≤10 MiB)
  render inline, lazily, and enlarge on click. Content is fetched
  through the existing grant-checked download endpoint with the
  auth header and held in browser memory only (object URLs revoked
  on conversation switch/logout, and a fetch resolving after unmount
  creates no object URL). SVG, video/audio, PDF, Office,
  ZIP and oversize files stay download-only. No signed URLs, no
  server thumbnails, no DB migration.

### Fixed (M8.5 final QC)

- Chat UX: timeline scrolls inside its bounded box and opens at the
  newest message (older above); message pages fetch the latest page
  first. Conversation lists (Messages/Monitor/admin) sort by latest
  message activity, show that time, and viewer rows carry per-thread
  unread badges from unread Relay notifications.

- Browser QC of the six screens (admin + viewer, desktop/mobile)
  found the sidebar line icons invisible: `NavIcon` sized itself
  with the undefined `--icon-size-md` token; now `--icon-md`.
- Login follows the chốt screen spec: K logo, Vietnamese copy,
  show/hide token line icon, token styles instead of raw neutral
  palette. The CTA and landing follow token scope: `kv_` viewer
  “Mở Monitor” lands on Monitor, `kr_` admin “Mở Messages” lands
  on Messages.
- Viewer Settings no longer claims a later M8.5 slice; it states
  the viewer has no Settings and grants are Owner-managed.
- Sidebar labels no longer truncate (“Notifications”), Security
  tabs use KANSO selected tokens instead of black, avatar initials
  skip punctuation words, and pagination wraps on mobile.

### Added (M8.6 PR1 — one-command trial deploy)

- `scripts/deploy-trial.mjs` (`pnpm deploy:trial`): deploys the Windows
  trial stack in one command from an Owner-approved SHA only — run lock,
  clean-checkout/SHA verification, project-scoped Compose calls (the
  Finance containers are never addressed; `down`/`prune`/`volume rm`
  are refused by construction), `pg_dump` backup with SHA-256 before any
  change, a migration gate that stops by default while migrations are
  pending (`--allow-migrations` only with Owner approval), build +
  restart of `api`/`web` only, health poll, and a JSON deploy log with
  SHA, image IDs and backup hash. No automatic database rollback:
  forward-fix or a manual restore. `--dry-run` is a read-only preflight.
  Runbook: `docs/deployment/deploy-trial.md`. Trial only, not production.
  Hardened after review: full 40-char approved SHA required; backups and
  the deploy log live outside the repo (`~/.kanso-relay/trial-deploy`,
  user-profile ACL, in-repo override refused); migration gate normalizes
  TypeORM class-name/bigint renderings; preflight pins the trial network
  and loopback-only web port; `--dry-run` surfaces `docker compose ps`
  failures instead of reporting nothing running. Adversarial review
  round: compose port/isolation validation is now two fail-closed
  layers (strict static allowlist — exactly one `ports:` key, no
  anchors/merge/extends/flow/long syntax, no `network_mode`/
  `privileged`/`expose`/external/bind escapes — plus the canonical
  `config --no-interpolate --format json` model parsed in memory and
  never printed/logged); duplicate/malformed `WEB_HOST_PORT` refused;
  every Docker call pins `--context default` and shell steering vars
  (`DOCKER_*`/`COMPOSE_*`/`GIT_*`/`WEB_HOST_PORT`) are stripped from
  the child env case-insensitively; deploy CLI tests also run on
  `windows-latest` in CI.

### Added (M8.5 Slice 7-8 Profile preferences, metadata Search, Presence)

- Profile shows the real identity with persisted per-identity
  preferences (theme, density, language, in-app notifications) via
  `GET/PATCH /profile/preferences`; password/2FA/session security
  stays an explicit M9 state, no fake controls.
- Metadata Search (`GET /search`) covers Directory (never for
  Monitor-only viewers), threads the caller participates in or holds
  an active Monitor grant for, and document metadata inside those
  threads — permission-filtered before return, message
  text/preview/snippet never selected or indexed.
- Search results are actionable in their own mode: thread/document
  results carry `mode` (`messages` for participant threads, `monitor`
  for Monitor-grant threads) and open that screen with the thread
  selected; Directory results select the Directory entry.
- Search/notification opens are direct by thread id, beyond list
  pagination caps: the admin view fetches the thread itself instead
  of paging the list, and the viewer keeps a directly opened thread
  selected even when it sits beyond the first list page.
- Operational Presence (`GET /presence`, shown in Directory):
  `processing` from an unexpired queue claim, `active` from recent
  token use within TTL, stale observation `offline`, no observation
  `unknown`; never productivity/work-status inference.

### Added (M8.5 Slice 3b Activity real Relay events)

- Right-rail Hoạt động now loads `GET /threads/:id/activity`:
  recorded Relay events only (thread created, member added/removed
  from the membership audit trail so removed members keep their history,
  message queued/claimed/acked/dead-letter, Monitor grant
  issued/revoked/expired) as compact `event · actor` rows.
  Metadata projections only — message content columns are never
  selected; ACK/claim stay transport-only, never work status.
  Access is participant, active Monitor grant viewer (own grant
  rows only), or admin metadata scope; others get 404.

### Added (M8.5 Slice 5 Notifications/unread)

- In-app Notifications derived only from recorded Relay events
  (participant/Monitor `message.queued`, Monitor grant
  issued/revoked/expired, dead-letter), permission-filtered at read
  and open time with no message content/preview. Revoked/expired
  grants hide Monitor thread events immediately. Per-identity read
  markers (separate from delivery ACK) drive unread filters, mark
  one/all read, and sidebar badges for admin and viewer workspaces.
  No push/realtime.

### Added (M8.5 Slice 4 Directory)

- Directory Humans/Agents/Departments on real data: viewer-only
  identities are humans until M9 human login, agent-token identities
  are agents, and the 9 Agent Standard departments are seeded
  idempotently by code with structure/activation/membership/
  appointment kept separate. Membership grants no rights; Monitor
  grants stay in Settings. Agent suspend/reactivate moved to
  Settings → Agents. Membership states (member / former member /
  not a member) are preserved from API to UI; department counts
  include current members only.

### Added (M8.5 Slice 3 right rail info/documents)

- Right rail Thông tin shows the real thread: kind, viewer
  permission, members with joined time, created/updated.
- Tài liệu lists file/image/video parts and links from the
  authorised viewer messages already loaded, newest first, with
  Tất cả/Hình/Video/File/Liên kết filters, sender and time, and
  authorised download. The admin metadata view shows an explicit
  no-content-authority state instead of documents. Hoạt động stays
  an explicit empty state until a real Relay event source exists.

### Added (M8.5 Slice 6a Owner Monitor grant UI)

- Settings gains Monitor grants: Owner issues/revokes viewer tokens
  (plaintext shown once) and grants/revokes per-thread Monitor access
  with audited reason and optional expiry, on the existing Owner-only
  backend. Admin delegation (slice 6b) remains off.

### Added (M8.5 Slice 2 app shell)

- Six-menu shell (Messages, Monitor, Directory, Notifications,
  Settings, Profile) with line icons, desktop icon sidebar and
  mobile bottom navigation, for both admin and viewer workspaces.
- Conversation screens use list + timeline + right rail
  (Thông tin/Tài liệu/Hoạt động) from shared components/tokens;
  Monitor is read-only, group avatar stacks members with count,
  filter labels are Tất cả / Cá nhân / Trực tiếp / Nhóm.
- Messages/Monitor list state is cached per mode and loads never
  clear existing rows, fixing the list flashing to empty after
  switching modes.

### Added (M8.5 Slice 1 global tokens + shared components)

- `apps/web/src/styles/tokens.css` — KANSO Soft Neutral colors plus
  iOS typography, 4pt spacing, radius, shadow, icon, layout, motion
  and state tokens; `index.css` imports it and maps shadcn variables
  to KANSO values. Components consume tokens only.
- `apps/web/src/components/shared/` — Avatar/GroupAvatar (stacked +
  count), FilterTabs, ConversationListItem, MessageBubble,
  RightRail (Thông tin/Tài liệu/Hoạt động), compact ActivityRow and
  EmptyState, with tests. Button variants now use token colors.

### Added (M8.5 Slice 0 contract foundation)

- `docs/design/m85-slice0-contract.md` — phase matrix, permission matrix,
  content-boundary field table, Activity event semantics (Relay events
  only, ACK is not work completion), UI/API read contract.
- `docs/adr/0023-admin-delegation-monitor-grants.md` — draft ADR for scoped
  Admin Monitor-grant delegation; Owner approval required before slice 6b.
- `packages/shared/src/ui-contract.ts` — shared contract types (roles,
  activity events incl. `thread.created`, conversation list, presence,
  directory entries with avatar and separate department
  structure/activation/membership/appointment states).

### Added (M8.5 UI design spec package)

- `docs/design/` — Owner-approved M8 UI chốt, screen spec, 12-screen
  wireframes (Markdown + HTML), KANSO Soft Neutral color tokens, global
  design tokens, and M8.5 UI Foundation & Backend Readiness plan with
  roadmap draft. Design spec only; no implementation, merge or deploy.

- Fixed M8 Monitor thread listing returning HTTP 500: paginated
  `getMany()` ordering used a raw joined-table alias, so TypeORM
  could not resolve the order column metadata. The query now joins
  and orders through the `ViewerThreadGrant.thread` relation, with
  unit and PostgreSQL integration regression coverage.

- Fixed trial dashboard routing after M7/M8: Vite bundles now emit to
  `/dashboard-assets` instead of Vite's default `/assets`, which is
  reserved for the M7 asset API and proxied by nginx. Trial nginx
  serves `/dashboard-assets/` as static files and proxies `/viewer`
  to the API for M8 Messages/Monitor reads and asset downloads.
  Regression tests pin the bundle namespace and every API proxy.

- Implemented the M8 read-only viewer: separate hashed `kv_` tokens, Owner-only issuance/revocation, per-token/per-thread Monitor grants with optional expiry and required reasons, metadata-only audits, membership/grant checks for message and asset reads, viewer-only routes, and a responsive Messages/Monitor workspace. Admin thread-content endpoints remain metadata-only. Requires `RELAY_OWNER_AGENT_ID` for viewer token/grant administration; not deployed.

- Added the repo-local UI/UX Pro Max agent skill at
  `.agents/skills/ui-ux-pro-max`, pinned to upstream commit
  `220148514edcea428b28176f25f9b5e47c702db2`. Preserved its MIT
  license and attribution. This adds agent guidance and local reference
  data only; no KANSO Relay runtime dependency was added.

- Added the repo-local UI/UX Pro Max agent skill at
  `.agents/skills/ui-ux-pro-max`, pinned to upstream commit
  `220148514edcea428b28176f25f9b5e47c702db2`. Preserved its MIT
  license and attribution. This adds agent guidance and local reference
  data only; no KANSO Relay runtime dependency was added.

- Fixed the trial nginx config missing the M7 `/assets` proxy: asset
  upload/download requests fell through to the static dashboard.
  `location /assets` now proxies to the API with
  `client_max_body_size 9m` (above the 8 MiB chunk cap; nginx's 1m
  default would 413 larger chunks) and request buffering off so chunks
  stream to the API. A unit test pins every API path prefix to a proxy
  location in `apps/web/nginx.trial.conf`.

- Started M7 assets/files: accepted ADR-0020 defaults (50 MiB/file, 10
  assets/message, real MIME verification, 24-hour unattached TTL,
  chunked/resumable upload, separate rotating asset key ring and authorised
  Relay download streaming). Added asset/message-asset schema, local storage
  adapter, upload/complete/metadata/download endpoints, file/image message
  parts and transactional attach validation. Review hardening: chunks are
  encrypted before storage, upload/complete/download stream with byte and
  concurrency bounds, image dimensions are verified at attach, retention
  deletes attached assets orphaned by message purge, Compose duplicate keys
  are CI-checked, and backup tooling archives the asset volume with a paired
  SHA-256 manifest. Not deployed.

- Split legacy messaging, queue, admin, MCP and shared-envelope modules,
  plus the largest API e2e suites and M3 harness, by responsibility under
  ES-21/ES-22 before M7. Public service/controller exports, routes, message
  validation, queue semantics and test registration order are preserved;
  the corresponding baseline entries and shared-envelope exceptions are
  removed.

- Fixed the API production image's missing entity JavaScript by recursively
  excluding TypeScript incremental metadata and deleting any surviving cache
  before the container build. CI now boots the image against an empty,
  isolated PostgreSQL container, verifies migrations ran, and requires a
  healthy `GET /health` response.
- Documented the Relay chat feature map in `docs/roadmap.md` as
  direction only: foundation features stay in M6–M9, the interaction
  layer (quote, forward, mention, reaction, read receipts) is a
  post-M9 candidate, and search, a global file/image library,
  presence and realtime push stay deferred. No scope, milestone or
  implementation change.
- Fixed API and web container builds by installing pnpm dependencies only
  after the complete workspace is copied, preserving the shared package's
  TypeScript executable in Windows/BuildKit contexts. CI now smoke-builds
  both production images and runs the native hook/outbox suites explicitly
  on Linux with `jq`.
- Excluded local agent, cloud and watcher state directories (`.local/`,
  `.agents/`, `.codex/`, `.aws/`) from Docker build contexts so local
  configuration and credentials cannot enter image build layers or cache.
- Excluded ignored TypeScript incremental-build metadata from Docker contexts;
  stale host metadata could otherwise suppress runtime JavaScript emission
  after Nest cleaned `dist`, leaving migrations unable to load entities.

- Added a fail-closed, default-off canonical message write gate. Legacy text
  writes remain available; blocked canonical attempts have no persistence,
  audit, recipient-resolution or DM-creation side effects. MCP handle sends
  enforce the gate before resolving the recipient.

- Documented the Orca-only coordinator/child launch flow, stable Relay
  coordinator identity, and TUI readiness gate in `AGENTS.md`.
- Clarified that child launch requires Pool-issued eligibility and lease,
  the fixed `codex-tk` startup command, and readiness in the exact worktree.
- Clarified the Hanah–Coordinator boundary: the Coordinator owns Orca child
  delegation and reports child results back to Hanah.
- Clarified child Pool setup: use the canonical workspace's Pool URL/token-file
  configuration, acquire through Pool, and activate, renew, and release each
  lease through the watcher-compatible lifecycle.
- Clarified that Pool-backed Orca children require a parented child worktree
  before the leased `codex-tk` terminal is started and bound to orchestration;
  terminals opened in the Coordinator worktree are sibling tabs, not children.

### Added (Engineering standard v1.2 — anti-bloat/responsibility rules — 2026-12-14)

- Added ES-21 (anti-bloat) and ES-22 (responsibility separation) to
  `docs/standards/engineering-standard.md` (Owner decision
  2026-12-14): line ceilings by file kind with a defined counting
  scope, generated/vendor exemptions, a complete 23-file baseline
  over ceiling on main `b8c0a75` under a no-net-growth grandfather
  ratchet (split before M7), exception path with expiry, and a
  deterministic checker (`pnpm check:line-counts`,
  `scripts/check-line-counts.mjs` + `scripts/line-count-baseline.json`,
  fixture tests in `scripts/check-line-counts.test.mjs`); the
  checker exempts vendor code only under a registered provenance
  entry (upstream, pinned version, source), caps exception expiry
  at 30 days after creation and the recorded next milestone, and
  counts the git view (tracked + untracked non-ignored) with a
  physical-walk fallback for exported trees; CI runs both the
  checker fixtures and the repository line-count gate. Rule count
  is now 57 (ES-22, SOP-13, QG-7, GW-7,
  RS×8). ES-22 records the admin/content boundary provenance:
  metadata-only inspect is normative in specification §10 on the
  unmerged M6 branch and is not yet main behaviour; no new admin
  decrypt path may be added.
- Hardened ES-21 generated and vendor exemptions: generated output now needs
  an exact-path registration with generator, regeneration command and
  lowercase SHA-256 content digest in addition to matching header metadata;
  changed, missing, duplicate, traversal or malformed registrations fail
  closed, and reviewers separately verify true generator provenance. Vendor
  tree manifests now sort paths in locale-invariant code-unit order. CI is
  configured to run the fixture and repository line-count gates on pull
  requests targeting `main` and pushes to `main`; this records configuration,
  not a claim that a remote workflow run has completed.

### Added (M6 canonical typed messages branch — 2026-12-14)

- Clarified controller and engineering-standard wording: break-glass
  `inspect` returns redacted metadata only and never decrypts or returns
  message content; admin authority is not content authority.
- Added additive `messages` content-format/schema/correlation/reply
  columns with a rollback guard, REST + MCP canonical send through the
  shared envelope validator, and dual-read claim/inbox projection with
  per-message `contentError` isolation. Legacy text remains
  `legacy_text` to preserve the 256 KiB cap and exact round-trip.
  Branch-only; not merged or deployed.
- Reconciled M6 with main `623e555` (ES-21/ES-22) on 2026-12-15 and
  reconciled the line-count gate explicitly: baseline counts now
  record queue 986, messaging 928, REST/MCP e2e 912 and admin
  controller ratcheted down to 302; `message-envelope.ts` (711)
  and shared `types.ts` (437) carry Hanah-owned ES-21 exceptions
  expiring 2027-01-13 or M7, whichever is sooner, to split before
  M7. No further growth is allowed.
- `inspectMessage` is now explicitly metadata-only: admin inspect no
  longer decrypts or returns message content, returns
  `contentRedacted: true`, and audit records contain metadata/reason only.
  Admin authority is not content authority; any future content-access
  mechanism requires a separate Owner decision and design. Historical
  changelog entries below describe the earlier decrypting implementation
  and are superseded for current behaviour by this entry.

### Added (Reusable Orca watcher installation — 2026-12-14)

- Added a Windows installer and reusable templates for per-repository Orca
  watcher deployment. Machine-specific workspace/recipient configuration,
  secret-file references, PID/heartbeat, lease/session state, logs and
  Scheduled Task helpers live only under ignored `.local/`; token values are
  never rendered or logged. Auto-launch and task registration remain explicit
  opt-ins.
- Added deployment guidance for installation, bounded supervision, health
  checks, two-message/same-terminal live acceptance, troubleshooting and
  rollback, plus contract tests for safe defaults and ignore coverage.
- Corrected Windows supervision so the Scheduled Task maintains an
  Orca-owned controller terminal instead of running the watcher headless.
  `watch` now fails before Relay/Pool activity when Orca sender identity is
  absent, controller shells are excluded from wake-target resolution, and
  bounded Orca send error codes are retained for incident diagnosis.
- Added named Windows watcher instances. Each instance now isolates its
  config, PID, state, logs, controller ownership and Scheduled Task under
  `.local/orca-wake/<instance>/`, while one KANSO Relay checkout can target
  a different exact Orca workspace for each Relay recipient.
- Added an operator guide to every generated Windows watcher instance covering
  the visible controller tab, accidental-close recovery, bounded restart
  budget, intentional stop order and safe live-acceptance sequence.

### Fixed (Watcher health gate and lifecycle — 2026-12-13)

- Accepted Pool's public `in_use` profile status only for the exact
  adapter-held lease (bounded UUID and live phase match); missing or
  mismatched identity remains fail-closed and retains reconciliation
  state to prevent a second launch beside an unverified terminal.
  Auto-launch now opens a normal exact-worktree shell, starts Codex
  through the shell without applying a TUI-idle wait to the plain
  shell, then requires exact-handle Codex TUI readiness before
  delivery; profile/launcher validation stays generic (`tkN` with the
  matching positive safe integer), while Pool remains authoritative for
  eligible runtime profiles.

- Prevented an unmanaged existing Orca terminal from blocking pending
  Relay delivery when Pool auto-launch is enabled: it is never woken,
  trusted, closed, or treated as healthy; the adapter instead acquires
  and binds a fresh Pool-owned terminal. Auto-launch off and ambiguous
  target resolution remain fail-closed, and launch/reconcile bounds
  continue to prevent duplicate delivery.

- PR #5 final P1 hardening: auto-delivery/rotation now requires an
  adapter-owned lease and authoritative Pool profile status; known
  legacy terminals always fail closed for operator reconciliation.
  The pre-delivery gate consumes one watcher-health snapshot covering
  live process, fresh heartbeat, exact workspace/recipient and an
  independently held process identity (no PID-only tautology), with
  unit and local HTTP Pool/watcher integration coverage.

- Pre-delivery pool/terminal health gate before waking an existing
  terminal or opening a new one; quota-exhausted/action-required/
  no-progress adapter-managed terminals rotate within a bound
  (default 3 per 15 minutes), never killing the old terminal, with
  idempotent IDs-only redelivery. Unknown legacy terminals fail
  closed for operator reconciliation. Exact recipient-handle to
  canonical-workspace routing; no active-worktree guessing.
- PR #5 rework round 2 (consolidated): mandatory recipient handle,
  single HealthSnapshot provider, unknown health fail-closed, shared
  held-delivery state machine (no resend), supervisor-owned restart
  ledger.
- PR #5 lifecycle final: watcher-health observation is pure, so repeated
  `precheck`/`diagnose` calls cannot record attempts or exhaust the
  restart ledger. A ledger write is explicit only after an actual
  authorized restart (execution/recording remains deferred here), and
  PID-reuse validation uses OS-observed process-start identity instead
  of reconstructing identity from the PID record under test.
- PR #5 review rework: metadata forwarding through the public
  supervisor API, owned target preserved after rotation (old
  terminal alive), health gate for every existing/legacy terminal,
  `watch --once` PID cleanup, no model wake on empty queue/stale
  watcher, watcher workspace/recipient/process-identity validation,
  platform-correct Windows relay-agent path tests.
- Watcher PID/heartbeat lifecycle: stale-PID cleanup, duplicate
  watcher refusal, fallback stale-watcher detection, bounded
  restart policy. `relay-agent.mjs` config discovery via explicit
  path or Git common-dir, not branch-main search. Watcher
  restart/deploy still requires separate Owner authorization with
  the documented acceptance probe; not executed here.

### Changed (Roadmap standardisation — 2026-12-13)

- `docs/roadmap.md` is now the single canonical roadmap, updated to
  2026-12-13 reality (trial deployed `d277db7`, auto-launch enabled,
  fallback off, 30-minute stability monitoring, measured wake quota);
  root `ROADMAP.md` is a pointer, with its Phase 0–4 content mapped
  into the canonical document. Fresh pool-opening remains unproven
  until the quota-exhausted session closes. Proposed numeric metadata
  bounds added for Owner approval; ADR-0019/0020 remain Proposed.
  The M6–M10 direction and order were Owner-approved 2026-12-13;
  remaining draft only: numeric wire limits, ADR-0019/0020, and
  per-milestone implementation approvals. `docs/deployment/production.md`
  remote/code-source text aligned with the active branch/PR flow
  (checklist row 19, §5.2, gap G-13 resolved).

### Added (Post-MVP roadmap proposal — 2026-12-13)

- Added a draft `docs/roadmap.md` for Owner review with gated M6–M10
  proposals: canonical typed/multipart messages, assets/files, read-only
  conversation UI, human participation, then external adapters.
- Added proposed ADR-0019 for the versioned multipart message/metadata model
  and proposed ADR-0020 for opaque asset references with pluggable storage.
- Separated deployment/host authority from Relay data authority in repository
  policy and the roadmap: operators use only their own agent token; aggregate
  or cross-agent queue inspection requires explicit Owner approval and audit.

### Added (Orca Wake pool launcher spike — 2026-12-12, branch spike/orca-wake-pool-launcher, not merged)

- Fixed live-terminal exit detection after real Orca acceptance: a
  handle omitted from `worktree ps` after registration grace is not
  rotated while scoped `terminal list` still proves its PTY is live,
  including trust/startup screens; readiness falls back to bounded
  `terminal wait --for tui-idle` when the workspace is absent from ps.
- Added consumer-scoped `AUTO_LAUNCH_EXCLUDE_PROFILES` so operators can
  omit untrusted `tkN` homes from one watcher without disabling shared
  Pool profiles globally.
- Strengthened the fixed IDs-only wake guidance so a launched agent
  performs claim/process/ACK immediately instead of stopping after it
  merely reports the notification; ACK remains post-success only. The
  guidance now also discovers the main-worktree Relay config safely
  when a linked-worktree terminal has no Relay environment variables.
- Extended `apps/orca-wake` into an account-aware terminal launcher
  (ADR-0021): with `AUTO_LAUNCH_ENABLED=true` and no valid terminal,
  the adapter acquires a Kanso Pool lease, validates the `tkN`
  profile/launcher pair, creates the exact-worktree terminal running
  `codex-tk N`, activates the lease, delivers the normal orchestration
  wake, and renews while it owns the terminal. The existing fast path
  never calls Pool. Auto-launch defaults off; fallback automation
  remains disabled; Relay core and the Pool app are unchanged.
- Lease token is memory-only; persisted session state is non-secret
  and a restart with an orphan session enters reconcile-required
  instead of acquiring a duplicate. Rotation is bounded (default
  3 per 15 minutes). Rework round 1 (Codex review): Pool health path corrected to
  `/api/v1/health`, lease mutations carry UUID `requestId` +
  `leaseToken`, release `outcome` / fail `failureCode` enums with
  `auth_required` -> `auth_failed`, HTTP 409 `NO_ELIGIBLE_PROFILE`
  allowlist parsing, refresh + profile inspection during supervision,
  cross-platform Node lint script. Stub coverage grew from 54 to 91
  tests including a strict local HTTP contract stub; real
  Windows/Pool acceptance is pending Codex review. Rework round 2
  (real-E2E finding): launch command is exactly
  `codex-tk N -c check_for_update_on_startup=false` (automated
  terminals disable the startup update prompt; updates are centrally
  managed; never auto-answer an update menu), a readiness gate waits
  for tui-idle/agent-ready before waking a newly launched terminal,
  and a held orchestration receipt (`recipient_delivery_held`) no
  longer records wake success/cooldown — later ticks re-check
  readiness without duplicate mail. Stub coverage 97 tests.
  Correction round: fixed a duplicate `sessionState` key in the
  supervisor tests (pnpm lint no-dupe-keys) and moved the readiness
  gate to the real `orca worktree ps --agent-wait --json` envelope,
  exact-worktree scoped with agents[].address matched to the launched
  handle, ready/started from bounded state/programStatus, blocked
  from agentWait, fail closed on ambiguity/missing handle.
  Live-probe correction: programStatus is an object
  {state, observedAt}; state 'done' is ready only with
  hasLivePty=true and no agentWait, dead/missing PTY fails closed.
  Stub coverage 99 tests. Registration-grace correction (real-E2E
  blocker): a launched handle absent from `worktree ps` is
  not-yet-registered inside a bounded 30s grace, not exited; exit
  requires prior presence or grace expiry, so one launch no longer
  rotates through profiles. Trust agentWait reasons classify
  blocked; no auto-trust (Codex Homes pre-provision trust or Pool
  marks the profile ineligible).

### Added (Orca wake adapter spike acceptance — 2026-12-12)

- Added the Relay-to-Orca wake adapter spike under `apps/orca-wake`.
  Windows acceptance against Orca 1.4.267 corrected target discovery
  to scoped `terminal list`, corrected orchestration delivery flags,
  selected native `orca.exe`, and verified one pending Relay entry
  produces one IDs-only wake while a second tick is cooldown-suppressed.
- Failed Orca sends are no longer recorded as successful wakes; they
  remain eligible for retry and the disabled fallback automation.
  Stub coverage is 54/54. The fallback remains disabled and provider-
  switch acceptance remains open.

### Fixed (Review V2 remediation, W4/coordinator — 6.6 image digest, 6.8 metadata)

- 6.6 — Every container image is now pinned `tag@sha256:<digest>`
  (node, nginx, postgres in both Dockerfiles, both Compose files and
  the CI postgres service; digests are the multi-arch OCI index
  digests resolved from the Docker Hub registry). An exact tag alone
  is a mutable name, so `scripts/check-pinned-images.sh` now requires
  a valid digest as well as a full version tag; its test grew to
  11 cases (tag-only, digest-without-tag and malformed digest fail).
- 6.8 — CI header/step label and dev Compose comments no longer
  claim M1 / "no DB needed" / Docker unverified; E2E is labelled as
  running against the PostgreSQL service.

### Fixed (Review V2 remediation W1 — 6.1 typecheck, 6.7 warnings, 6.8 metadata)

- 6.1 — Root `pnpm typecheck` now passes from a clean checkout (no
  `packages/shared/dist`, no web `*.d.ts`, no `*.tsbuildinfo`) and
  emits nothing: API/web tsconfigs resolve `@kanso-relay/shared` to
  its source via `paths`; the API build config clears `paths` and
  pins `rootDir=src`, so emit layout and runtime resolution are
  unchanged. Web drops the composite project reference behind the
  TS6305 failures; app and node config files are checked by
  separate `noEmit` configs. Vitest gains the shared-source alias
  Vite already had, so web tests also run without shared dist.
- 6.7 — ts-jest `allowJs` warnings gone: Jest (unit + e2e) maps
  `@kanso-relay/shared` to source and transforms `.ts` only.
  React `act(...)` warnings in web tests gone (28 → 0): the
  QueuesPage fake-timer test advances timers inside `act`, and
  the SecurityPage nav test waits for the Tokens tab load.
  API unit 176/176, web 68/68, both verified without shared dist.
- 6.8 — `apps/api/package.json` description no longer claims
  WebSocket (clients poll, ADR-0008); the `format` script states
  the current reality (no formatter in repo; ESLint + typecheck).
### Fixed (Review V2 remediation, worker W2)

- 6.3 — Queue ack records the `processed_events` row with
  `INSERT ... ON CONFLICT DO NOTHING` instead of find-then-insert, so
  two recipients acking the same group message concurrently both
  succeed (previously the loser hit `UQ_processed_events_message_handler`
  23505 and its ack rolled back). Repro e2e
  `queue-processed-event-race` 2/2 (30 + 10 concurrent rounds, exactly
  one processed-event row per message); ack batch/lease semantics
  unchanged.
- 6.4 — Retention runs can no longer overlap destructively: each run
  holds `pg_try_advisory_xact_lock` in one transaction (a concurrent
  run returns `skipped: true` with zero counts), and the `expired`
  purge now requires the mark to be at least one retention interval
  old via the new nullable `messages.expired_at` column (migration
  `MessageExpiredAt20261212090000`, reversible; legacy NULL marks stay
  purgeable). Back-to-back manual runs no longer delete a message
  that was just marked. Unit 5/5, e2e `messaging-queue-retention`
  17/17 incl. a deterministic lock-holder overlap test.
- 6.7 — Fixed the pg `client.query()` deprecation warning (an error
  in pg@9): `QueueService.claim`/`renew` persisted the batch with
  `repo.save(array)`, and TypeORM's SubjectExecutor runs update
  subjects in parallel (`Promise.all`) on the transaction's single pg
  client. Both now use one `UPDATE ... WHERE id = ANY(...)`. Verified
  with `--trace-deprecation`: warning present before (stack through
  `queue.service.ts` claim), absent after across the queue/retention/
  REST-MCP e2e suites. Other array saves are inserts (bulk single
  INSERT) and the policy `Promise.all` reads use separate pool
  clients, so no other site needed changing.
### Fixed (Review V2 remediation, W3 — 6.5 X-Forwarded-For trust)

- 6.5 — The pre-auth rate limiter no longer trusts the first
  `X-Forwarded-For` entry (client-controlled; rotating a spoofed
  header bypassed the 300/min unauthenticated budget). New env
  `TRUSTED_PROXY_HOPS` (default `0` = ignore the header, key on
  the socket) declares how many appending proxies sit in front of
  the API; the identity is then the entry the outermost trusted
  proxy appended. Trial chain (Cloudflare Tunnel → nginx → API)
  is 2 hops — `.env.trial.example` and the deployment docs now
  say so. **Deploy note: set `TRUSTED_PROXY_HOPS=2` in the trial
  `.env.trial` when deploying this; without it all clients share
  one pre-auth budget keyed on the nginx container (safe, but
  coarse).** This supersedes the ADR-0018 4.7d trade-off note
  ("first entry is trusted"); `docs/api/rest.md` §3 wording needs
  the same update at merge time.
### Fixed (Review V2 remediation 6.2 — m5-busy e2e + ack/lease renew activation)

- 6.2 (test harness) — `m5-busy` failed with "worker.info never
  showed a claimed batch" and `afterAll` hung past 300 s. Root
  causes, both in `apps/api/test/m3/harness.ts`, neither in hook or
  queue semantics: (1) hook children inherited the shell env, so a
  leaked `HOOK_FALLBACK_MODE=1` deferred the fresh batch for the
  60 s staleness threshold (exactly the spec's claim wait),
  `HATCH_HOOK_DRY_RUN=1` never claimed, and a leaked
  `KANSO_RELAY_TOKEN_FILE` overrode the harness token inside
  `hook.sh` (401 on every poll) — hook env is now scrubbed, with
  explicit per-spec overrides still allowed; (2) `stopLoop` attached
  its `exit` listener only when called, so a loop that had already
  died hung teardown forever, and its SIGKILL escalation checked
  `child.killed` (signal sent, not exited) so it never fired —
  exit is now tracked from spawn, the loop runs in its own process
  group (wake children die with it), and teardown is bounded. The
  m5-busy claim-wait error now carries `worker.info` + the loop log
  tail. Regression test added to `m5-busy.e2e-spec.ts`; no timeout
  was widened and no assertion weakened.
- 6.2 (ack/lease) — `renew.sh` existed but nothing activated it on
  the real wake path: the hook process exits when `wake` prints its
  result (ADR-0014) and never learns the worker PID, and the worker
  prompt only said to renew after ~240 s of processing, while the
  300 s lease runs from claim time. The hook/fallback worker prompts
  now renew once immediately at worker start (extending a still-live
  lease to 300 s from worker start) and heartbeat every ~150 s for
  long processing; `renew.sh` now also accepts the hook env names
  (`KANSO_RELAY_URL` / `KANSO_RELAY_TOKEN` /
  `KANSO_RELAY_TOKEN_FILE`) instead of exiting 2 on the names the
  real path actually carries. Ack/renew semantics unchanged (bound
  to batch + live lease): a lease already expired at worker start
  still cannot be renewed or acked — the batch is requeued and
  re-delivered (dead-letter after 5 attempts); any late-ack grace
  would be a semantics change for Owner decision.
### Added (Relay agent workflow, 2026-12-13)

- Added `node scripts/relay-agent.mjs` (with the `pnpm relay:process`
  alias), a deterministic claim/read/ACK command scoped to
  the repo-configured sender allowlist (`config/relay-agent.json`, default
  `muse-hanah` only). It resolves the machine-local token without
  exposing it, validates the authorized queue snapshot before and after
  claim, retries only safe reads and idempotent ACKs, and returns the
  processed message content as structured JSON.
- Recorded the bounded standing Relay authorization in `AGENTS.md` and
  added focused tests for success, repeat-run idempotency, sender
  default/config-driven sender policy, rejection, bounded failures, token
  redaction, and claim mismatches.
- Added `node scripts/relay-send.mjs` for outbound Relay handoffs. It
  verifies the repo recipient allowlist and exact DM membership, uses a
  UUID idempotency key, reports an explicit Relay receipt, and fails closed
  without Orca fallback. Repository routing rules now reserve Orca for
  worker/worktree/terminal coordination unless the Owner names it.

### Fixed (Independent technical review remediation, Codex 2026-12-08, 7.2/10)

All findings 4.1–4.9 verified independently against source; every
confirmed finding fixed with a repro test (failing on base `14429af`,
passing on the fix), merged to main `09987e4`, and re-verified on
main (lint clean, build pass, unit API 176/176, web 68/68).
No MVP feature expansion. Standards formalised in the same change:
Engineering Standard v1.1 (ES-14–ES-20), Development SOP v1.1
(SOP-13), Quality Gate QG-7 Independent Technical Review, ADR-0017,
ADR-0018.

- 4.1+4.2 (High) — Queue ack is now one conditional `UPDATE ...
  RETURNING` bound to batch + live lease; both requeue paths share
  one atomic helper. Repro `queue-ack-binding` e2e 6/6.
- 4.3 (High) — DM threads now have a database unique invariant:
  migration `DmPairIndex` (canonical pair + partial unique index
  `UQ_threads_dm_pair` + 3 CHECKs, backfill, fail-loud on
  duplicates/malformed rows); `23505` returns the winning thread.
  Repro `messaging-dm-concurrency` e2e 2/2; migration
  apply/revert/backfill verified. **Trial redeploy note: run the
  duplicate-DM detection query against the trial DB before
  deploying the migration.**
- 4.4 (High) — Break-glass purge/inspect are now one transaction
  with the audit row, audit-first; audit failure rolls back.
  New `admin.service.spec` 6/6.
- 4.5 (Medium) — Retention expiry filtering is now SQL-side
  (set-based UPDATE/DELETE, no whole-set loads, no `IN (...)` id
  lists); two-phase mark-then-purge preserved; new manual trigger
  `POST /admin/retention/run` (audit-logged). Retention e2e 16/16.
  A durable schedule is deferred; the in-process timer still
  resets on restart.
- 4.6+4.9 (Medium/Low) — `ARCHITECTURE.md` §4 now lists the 5
  sanctioned joint-transaction writes as approved exceptions
  (ADR-0017), enforced by `module-boundaries.spec` 5/5; 9 stale
  M1/scaffold doc spots fixed (incl. `MASTER_KEY` in
  `.env.example`). No file splits; service-method refactor
  deferred.
- 4.7 (Medium/Low) — Security hardening: nginx CSP + hardening
  headers; hand-rolled API security-headers middleware,
  `x-powered-by` off; public `/health` minimal, queue metrics
  moved to `GET /admin/health`; pre-auth per-IP limiter (300/min)
  before token verification with refund on success; `last_used_at`
  throttled to 5 min; rate-limiter buckets lazily evicted.
  Security e2e 7/7. **Live header check needs a trial redeploy.**
- 4.8 (Low/Medium) — Packaging: image tags pinned
  (`node:22.23.5-bookworm-slim`, `nginx:1.30.8-alpine3.24`,
  `postgres:16.16`) with a CI pin check (9/9); runtime from
  `pnpm deploy --prod` with compiled-JS migrations (4/4 on merged
  main); `.gitattributes` LF endings + Dockerfile CRLF hardening.
  **Full `docker build` still needs a docker host.**
- Merge-interaction fix on main: the 4.4 spec now stubs the
  `RetentionService` constructor dependency added by the 4.5 merge.

### Changed (Windows trial domain decided, branch `docs/windows-trial-domain`, 2026-12-08)

- Trial domain decided by the Owner: `relay.cucmamxoi.com`
  (`CORS_ORIGINS` and `RELAY_PUBLIC_URL` =
  `https://relay.cucmamxoi.com`; Tunnel hostname
  `relay.cucmamxoi.com`). `docs/deployment/windows-trial.md` now
  uses the real value in every decided example (§2, §5, §6, §8, §9,
  §12, appendix) and §15 item 1 is marked decided; the production
  subdomain example (§14.1) and the Orca domain placeholder stay
  undecided. `docs/deployment/production.md` §2 (Trial host) records
  the decided domain. `.env.trial.example` keeps its generic
  placeholders and notes the real trial value in comments.

### Changed (Windows trial install simplified for the Owner's real environment, branch `docs/windows-trial-simplify`, 2026-12-08)

- `docs/deployment/windows-trial.md` — install process simplified
  against the Owner's confirmed environment (Git, Docker Engine,
  Docker Compose, WSL2 and Cloudflared already installed; C: drive
  223GB free; no separate Ubuntu WSL yet):
  - §3 keeps only a quick 1-command version check per tool; install
    instructions for pre-installed tools removed (7 install actions
    → 2: install a separate Ubuntu WSL distro, one apt line for
    helper tools). Disk need stated: under 10GB vs 223GB free.
  - New §3.7: Finance PostgreSQL protection — record the 3 running
    Finance containers before any Docker command, with an explicit
    forbidden-commands table (`system prune`, unscoped `down`,
    `down -v`, stop/rm/restart or volume/network removal of anything
    not in the trial project). Re-checked before `up` (§6.2) and
    after `down` (§12.3); §13.1 gains a Finance-incident row.
  - §4 source order: GitHub is now the official source (clone from
    `kansoplant/kanso-relay` after Hanah confirms the push); the
    bundle is backup handover only, kept as the fallback path.
  - §5.1/§7.1: `MASTER_KEY` and the first Admin Token are values the
    Owner holds (no longer generated from scratch in the main path;
    a one-line generation fallback remains for the case he holds no
    value yet). No value is ever sent to Hanah.
  - §15: 4 of 8 items answered (Git installed, Owner holds
    `MASTER_KEY` and the first Admin Token, 223GB free); 4 remain
    (subdomain, tunnel name, Orca domain, bundle commit
    confirmation only if the bundle path is used).

### Changed (Windows trial host ports, branch `docs/windows-trial-ports`, 2026-12-08)

- Trial host ports (Owner: host `3000` and `8080` on Windows are
  reserved for other apps, even when not running):
  `docker-compose.trial.yml` — web now publishes only
  `127.0.0.1:${WEB_HOST_PORT:-18700}:80` (default host `18700`);
  the `api` service publishes **no** host port (internal `:3000`
  on the Compose network only, reached via the web nginx proxy);
  `postgres` still publishes nothing (internal `:5432`).
  Explicit network `relay_trial_net` (real name
  `kanso-relay-trial-net`) attached to all three services and
  explicit volume name `kanso-relay-trial-pgdata` (key still
  `relay_trial_pgdata`); project name unchanged
  (`kanso-relay-trial`). No container-internal port changed and no
  application logic changed.
- `.env.trial.example` — new `WEB_HOST_PORT=18700` (the only host
  port in the stack; change this one value to move it).
- `docs/deployment/windows-trial.md` — all host-port references,
  curl commands, Tunnel config (now `http://localhost:18700`) and
  the §6.1 `config` check updated in sync; remaining `3000`/`8080`
  mentions are only the explanation of why those host ports are
  avoided. `production.md` needed no change (its `:3000`
  references are the production systemd path, not the trial).
- Verified: `docker compose config` PASS with `WEB_HOST_PORT`
  unset (default `18700`), set to `18701`, and from
  `.env.trial.example`; test scripts re-run (backup-rotate,
  backup-daily, health-poll).

### Added (Windows trial deployment guide, branch `docs/windows-trial-doc`, 2026-12-08)

- `docs/deployment/windows-trial.md`: Vietnamese step-by-step guide
  for the Owner to deploy the Relay trial stack on his Windows
  machine (WSL2 + Docker Desktop + Cloudflare Tunnel), task
  `WINDOWS-TRIAL-2026-12-08`. Covers prep checks, bundle clone,
  `.env.trial` secrets, Compose up, first admin token by manual SQL,
  Tunnel (new hostname only, Orca untouched), Tunnel + MCP checks,
  end-to-end probe (production.md §11), backup/rotation/restore drill,
  daily ops, rollback table, Cloud Server migration (what changes vs
  what stays), and the info still needed from the Owner. Names, ports
  and env vars match the merged trial packaging (`03c9e25`):
  `docker-compose.trial.yml`, `kanso_relay_trial`,
  `127.0.0.1:3000` / `127.0.0.1:8080`, `DATABASE_PASSWORD` /
  `DATABASE_NAME`, entrypoint runs `migration:run` on api start, no
  `JWT_SECRET`/`TOKEN_SECRET`. Applied Worker C verification
  corrections: real claim shape (`batchId` + `entries[]` +
  `messages[]`, ack uses `entries[].id`; production.md §11
  "batch_id + entry_ids" wording is outdated), duplicate send
  returns `status: "delivered"` (assert `duplicate: true` + same
  `messageId`), revoked token → 403 vs wrong/missing token → 401,
  backup scripts exit 2 when the backup dir does not exist
  (`mkdir` first), verbatim verified MCP `initialize` curl +
  expected response, admin token `whoami`-only in MCP
  (`send_message` → `isError: true` `FORBIDDEN`). States plainly
  what is still unverified: first `up`, dashboard 200, and all
  Tunnel/TLS/systemd/hook checks can only run on the Owner's
  Windows machine (local verification passed but does not prove
  them).

### Added (Windows trial Docker packaging, branch `docker/windows-trial-packaging`, 2026-12-08)

- Docker packaging for the Windows trial host (WINDOWS-TRIAL-2026-12-08):
  `apps/api/Dockerfile` (multi-stage, node:22 + pnpm 9.15.4, runs
  migrations then `node dist/main.js` via
  `apps/api/docker-entrypoint.sh`), `apps/web/Dockerfile`
  (multi-stage, node:22 build + nginx:alpine runtime),
  `apps/web/nginx.trial.conf` (static dashboard + proxy of
  `/health /mcp /admin /queue /threads /messages /me` to `api:3000`
  with forwarded-host headers), `docker-compose.trial.yml` (stack
  `kanso-relay-trial`: postgres:16 + api + web, loopback-only ports,
  no ports mapping on postgres), `.env.trial.example` (template,
  no real secrets; `.env.trial` gitignored), and `.dockerignore`.
  `docker-compose.yml` (dev) untouched; no API/web code changed.
- Verification status: `docker compose config` PASS on
  `docker-compose.trial.yml` and on the dev `docker-compose.yml`
  (official standalone Compose binary v5.8.1, run from `/tmp`,
  2026-12-08) — YAML/interpolation only. `docker compose up` and
  the image builds have NOT run (no Docker daemon on this machine);
  the first `up` is on the Owner's Windows machine per the trial
  checklist. `docs/deployment/production.md` §2 (trial host),
  §3, §8, G-7 and G-13 updated accordingly; G-13 now records the
  GitHub push still blocked 403 after 5 attempts (2026-12-08
  14:50) — code reaches the Windows host by bundle, not GitHub.

### Fixed (operations guide, branch `docs/ops-admin-visibility-fix`, 2026-12-08)

- `docs/deployment/operations.md` §10 item 1: the admin thread-visibility
  decision was wrongly described as unimplemented. It was implemented
  in M5 (`GET /admin/threads*`, ADR-0013, e2e pass, acceptance C5 ĐẠT).
  Item 1 is now marked CLOSED and kept as a record; numbering kept
  unchanged (items 6–8 are referenced by number in the production
  readiness report).

### Fixed (native coding benchmark review, branch `docs/benchmark-reference`)

- `docs/benchmark/native-coding-benchmark.md`: corrected two
  wake-count inconsistencies against the raw evidence
  (`wakes.jsonl`: 33 rows, 186 acked, 0 missing) — §5.2 now reads
  33 wakes / 186 messages (32 measured wakes + 1 smoke wake), and
  the §8.2 breakdown now lists the smoke wake (it summed to 185
  against a stated total of 186). No acceptance verdict changed.
- Added Appendix C: post-measurement-point status at main `83bdfbd`
  (130 commits, 35 merges, 349 files, 16 ADRs; L6 partially
  superseded by the ADR-0016 fallback, still DISABLED; L16 partially
  closed by the verified rotation + restore drill; all other limits
  L1–L16 unchanged; unmeasured items still unmeasured).
- Added a counting note under the §2.1 coordination table: the
  responsive follow-up row shares the M5 coordinator lượt (Hanah
  coordinated task M5-FOLLOWUP-2026-12-08 directly), hence 6
  distinct coordinator turns for 7 rows.
### Added (production readiness verification — 2026-12-08, branch `prod/readiness-report`)

- `docs/operations/production-readiness.md`: re-verification of all
  8 production blockers against current evidence on main `83bdfbd`
  (0 of 8 closed — all still need an Owner decision or information),
  plus the status of §10 items 9–16 and the exact list of what the
  Owner must still provide or decide. No blocker was closed by
  rewording; the fallback and monitoring items now record precisely
  what exists (code + tests) versus what is still missing
  (activation, alert channel).
- `scripts/backup-daily.sh` + `scripts/backup-daily.test.sh`
  (12/12 PASS on a scratch DB): daily `pg_dump` wrapper — dated
  file, mode 600, SHA-256 printed, then `backup-rotate.sh`
  (dry-run first). Mechanism only; schedule, storage location and
  encryption at rest remain Owner decisions (D-8).
- `scripts/health-poll.sh` + `scripts/health-poll.test.sh`
  (11/11 PASS on a stub server): external `/health` poller — exit
  0 = healthy, one metadata-only log line per poll. Polling
  mechanism only; poller host and alert target remain Owner
  decisions (G-4).
- Ops log defined (`docs/deployment/operations.md` §12: location
  `docs/operations/ops-log.md`, append-only format) and started
  (`docs/operations/ops-log.md`, first entries 2026-12-08).
- Proposed 90-day token rotation cycle recorded in
  `docs/deployment/operations.md` §5.2 as a proposal only (Owner to
  confirm); open decisions for monitoring, token cycle and on-call
  contact added to operations.md §10 (items 6–8).
- `docs/deployment/production.md` corrected to current reality:
  D-10 (§1), §9.2 item 1, G-4/G-5/G-9 (§13) — the fallback is
  implemented and tested but DISABLED, not "not implemented"; a
  health poller exists but no alerting is wired to it.
- Re-verified on main `83bdfbd` (2026-12-08): `backup-rotate.test.sh`
  21/21, `apps/hook/fallback.test.sh` 52/52, `apps/hook/hook.test.sh`
  51/51, OSV audit 0 vulnerabilities (276 pinned packages).

### Added (post-MVP standards draft, branch `docs/standards`)

- Draft reusable standards in `docs/standards/` (for Hanah's review
  before formalisation; not yet part of the shared knowledge base):
  Engineering Standard (ES-1–ES-13), Development SOP (SOP-1–SOP-12),
  Quality Gates (QG-1–QG-6), GitHub Workflow (GW-1–GW-7), Recovery
  SOP (RS-0–RS-7), plus an index README. Each rule states how to do
  it and how to verify it, cites the KANSO Relay evidence it comes
  from, and ends with a "not yet applicable / limits" section
  (CI configured but never run on a remote, no Dockerfile, no
  production deployment, fallback implemented per ADR-0016 but
  starting DISABLED and not yet activated, no real VM drill).

### Added (standards v1.0 formalisation, branch `docs/standards-v1`, 2026-12-08)

- `docs/standards/engineering-standard.md` and
  `docs/standards/development-sop.md` formalised as **v1.0** (DRAFT
  label removed; review basis KANSO Relay M1–M5 + WAKE-REUSE-2026-12-08
  + post-MVP, main `83bdfbd`). `quality-gates.md`,
  `github-workflow.md` and `recovery-sop.md` stay DRAFT.
- Every rule in the two v1.0 documents now carries a layer label:
  **[Shared]** (general technical standard, reusable as written),
  **[Relay]** (KANSO Relay experience, true only in this project's
  context — stack, scale, Owner decisions), **[Harness]** (Muse-harness
  specific method or limit, not a general standard). Layer key and
  evidence snapshot in `engineering-standard.md` §1.
- All 46 unique rules (ES-13, SOP-12, QG-6, GW-7, RS×8) checked
  against project evidence (commits, ADR-0001–0016, acceptance
  record, benchmark measurements, test counts). No rule ID removed;
  one duplicated restatement removed (SOP-9's merge-gate checklist
  trimmed to a cross-reference to QG-1–QG-3). Two suspected
  duplicates checked and kept as cross-references (GW-3 no-force-push
  line → SOP-10; GW-7 "never push secrets" → ES-8). Each v1.0
  document records this in its own "Removed rules" section.
- The figure "75 rules" in the earlier draft report is wrong: the
  actual count is 46 unique rule IDs (verified by grep over
  `docs/standards/`). No document in this set ever stated 75.
- Benchmark numbers re-verified by git: at `fbe5b44` — 113 commits,
  28 merges, 335 files, 15 ADR, 14,987 source lines / 4,828 test
  lines (source = `.ts/.tsx/.mjs/.sh/.sql` excluding test-named
  files; test = unit `*.spec.ts`/`*.test.ts(x)` 4,109 + hook
  `*.test.sh` 640 + `scripts/backup-rotate.test.sh` 79; e2e specs
  4,655 lines counted in neither); at `83bdfbd` — 130 commits,
  35 merges, 349 files, 16 ADR, 15,417 source lines / 5,176 test
  lines by the same definitions.
- Evidence corrections in the still-DRAFT companions (DRAFT status
  unchanged): QG-2 — M5 merged run was e2e 99/99 with hook 37/37
  (51/51 came only after the follow-up merge, main `302eff1`);
  RS-1 — rotation run for real + restore drill verified post-MVP
  (trial/scratch data); RS-5 — drill preparation 17/17 checks PASS,
  real drill still not run; RS-6 + Limits — fallback now exists
  (ADR-0016, staleness-gated second hook, starts DISABLED, 52
  checks) but is not yet activated; harness-down still uncovered.
  Limits sections kept in all documents; no limit deleted without
  evidence.

### Added (standards layer labels for DRAFT companions, branch `docs/standards-v1`, 2026-12-08)

- Every rule in the three still-DRAFT companions now carries a layer
  label ([Shared] / [Relay] / [Harness], same scheme as the v1.0
  documents): QG-1–QG-6, GW-1–GW-7, RS-0–RS-5 and RS-7 (RS-6 already
  labelled). DRAFT status unchanged; no rule content and no limit
  changed.
- Notation fix: the rule-count shorthand for the RS group is now
  "RS×8" (it was previously written in a form grep reads as a rule
  ID that does not exist — RS runs RS-0–RS-7) in
  `docs/standards/README.md`, `engineering-standard.md` (2 places)
  and `CHANGELOG.md`. Unique rule count verified by grep: 46.

### Added (post-MVP native coding benchmark draft, branch `docs/native-benchmark`)

- `docs/benchmark/native-coding-benchmark.md` (draft for Hanah's
  review): assessment of Muse's native capability across the KANSO
  Relay build — programming, native sub-agent coordination, Autonomous
  Execution, testing/acceptance, bug discovery and fixes, recovery
  after runtime restart, source management, measurable time/quota,
  and 16 discovered limits. All figures grounded in existing records
  (commit log, benchmark docs, MEMORY.md); unmeasured items are
  marked "chưa đo được" with a measurement proposal each.

### Added (VM Recovery Drill prep — 2026-12-08, post-MVP item 2, preparation only)

- Drill preparation verifier `scripts/drill-prep-verify.sh`: seeds
  3 simulated pending messages into the dev DB, takes a trial
  `pg_dump`, proves it restorable into a scratch DB (identical row
  counts + per-table checksums), then re-runs the M5 S3
  environment-loss simulation (PostgreSQL stopped, `node_modules`
  deleted, pnpm moved aside) and verifies `scripts/bootstrap-dev.sh`
  restores the environment with the queue intact and exact-ID
  redelivery. First run 2026-12-08: 17/17 checks PASS. The real-VM
  drill itself has NOT run.
- Drill plan updates (`docs/recovery/vm-replacement-drill-plan.md`):
  preparation status (§0); snapshot counts now include
  `thread_members`; new prerequisite 8 (backup proven restorable
  before the drill); prerequisite 3 explicit that open D-2
  (master-key custody) blocks the drill; prerequisite 4 names the
  checkout source (GitHub after item 1, verified git bundle as
  recorded fallback); step 2 notes `bootstrap-dev.sh` is a
  dev-only installer and fresh hosts need apt index time.

### Added (post-MVP fallback — FR-W6, ADR-0016)

- Fallback polling implemented as a harness-polled, staleness-gated
  hook — not a Muse cron: a second hook definition
  (`kanso-relay-fallback-hook`, 60 s poll, starts DISABLED) runs the
  same `hook.sh` in fallback mode (`HOOK_FALLBACK_MODE=1`, wrapper
  `apps/hook/kanso-relay-fallback-hook.sh`, definition template
  `apps/hook/kanso-relay-fallback-hook.json`). In fallback mode the
  hook acts only when the oldest pending entry is older than
  `HOOK_STALE_AFTER_SECONDS` (default 60 s); while the primary hook
  is healthy it stays silent and costs zero quota. Wake payloads now
  carry `"source": "hook"` (primary) or `"source": "fallback"`.
- The cron-worker fallback proposed in ADR-0014 §3 is REJECTED in
  ADR-0016: a 60 s Muse cron is `mode: task`, i.e. one agent turn
  per tick (1,440/day) even with an empty inbox, violating the
  Owner's first fallback priority (no quota burn when empty).
  Harness-down remains uncovered (nothing outside the harness can
  spawn a worker); messages stay safe in PostgreSQL.
- `apps/hook/fallback.test.sh` (52 checks, stub relay only,
  simulated data): no wake on fresh work, no double wake after the
  primary claimed, exactly 5 fallback wakes for one never-acked
  message then silence after the server's 5-attempt dead-letter,
  wrapper forcing fallback mode verified against a test runtime
  with the real harness contract. `apps/hook/test/stub-relay.py`
  extended: enqueue accepts `createdAt`, claim increments
  `attemptCount`, new `__control__/requeue` endpoint models lease
  expiry with dead-letter at 5 attempts. Existing hook tests still
  pass (51/51).

### Added (WAKE-REUSE-2026-12-08 — Worker C: end-to-end verification on the real harness)

- End-to-end verification of the Native Hook through the real harness
  (dry-run first, then enabled; simulated data only, local relay on a
  dedicated scratch DB `kanso_relay_hook_verify`): 32 real worker
  wakes, 185 simulated messages, 185 acked, 0 lost, 0 duplicate.
  Full record: `docs/benchmark/reuse-measurements.md`, raw data in
  `docs/benchmark/reuse-results/`.
- **M-1 PASS** (criteria unchanged): the hook wakes a worker through
  the real Hatch runtime `wake` function; every worker read its batch
  via MCP `inbox` and acked via REST, verified in PostgreSQL.
- **M-2 PASS** (criteria unchanged): send → REAL worker-start
  (worker's own first-action `date +%s%3N`, the PoC definition — not
  the old `detected_at` definition), N=20: median **10 501.5 ms**,
  p95 **12 789 ms** (thresholds 30 000 / 60 000 ms). The ~2 s gap vs
  the test-mode p95 is the harness spawn the old definition never
  measured.
- Idle 10 min → 0 wakes (60 silent polls); batch 5 → exactly 1 wake;
  bursts 20 and 50 → 1 wake each, 0 lost/0 duplicate, re-ack 50/50
  `missing`; idempotency-key resend → `duplicate: true`, exactly 1
  wake; seen-but-no-worker recovery verified in practice (manual
  wake with no worker → lease expiry → server requeue with 10 s
  backoff → re-claim after the 240 s seen TTL → real worker acked,
  exactly one processing effect); API restart recovery verified
  (42 s down, 3 `failed` polls, automatic resumption, post-restart
  e2e 6 202 ms). VM replacement remains open (needs a separate
  Owner-approved drill).
- **Harness serialisation answered** (ADR-0014 open item): when a
  second batch arrives while a worker runs, the harness queues the
  wake — two runs, zero overlap; the next worker starts ~12–14 s
  after the previous finishes (batch-2 queueing delay up to ~105 s
  under load). FR-W4 on the real path rests on the harness queue +
  server claim/lease + seen dedup.
- Measurement drivers (`scripts/measure-reuse-latency.sh`,
  `measure-reuse-burst.sh`, `measure-reuse-idle.sh`,
  `measure-reuse-busy.sh`) for the real harness. No source-code
  change was needed: the recovery mechanism worked as designed.
- Note (superseded 2026-12-08, after the merge): the verification-only
  `KANSO_RELAY_HOOK_SH` override has been removed; the installed
  wrapper now defaults to the main checkout's `apps/hook/hook.sh`
  (main `302eff1`), the main checkout is on `main`, and the M5
  leftovers were moved to
  `~/workspace/operations/agent-state/m5-recovery-leftover-2026-12-08/`.
  The hook stays ENABLED on the local relay only (simulated data,
  scratch DB).

### Added (post-MVP — operational acceptance preparation, 2026-12-08)

- Operational acceptance checklist
  (`docs/operations/operational-acceptance.md`): 58 items with
  pass/fail criteria and evidence columns — daily operations,
  backup/restore, access control and secrets, incident runbooks,
  capacity and limits, security, change process, rollback criteria,
  and go/no-go conditions. Verdict: **not yet acceptable** — 32
  PASS, 5 PARTIAL, 15 NOT MET, 6 NOT VERIFIED; 8 blockers listed
  in §10 (production host + TLS, master-key custody, first admin
  token holder, production backup schedule/storage, real-VM drill,
  harness/hook fallback, monitoring/alerting, D-9 go-live
  approval). Linked from `docs/deployment/production.md` and
  `docs/deployment/operations.md`. Preparation only: no production
  deployment, no feature change.

### Changed (acceptance record, 2026-12-08 — Hanah review)

- `docs/benchmark/milestone-5-acceptance.md` now records the
  re-verified M-1/M-2 PASS verdicts (§4, evidence in
  `docs/benchmark/reuse-measurements.md` §10), keeping the M5 FAIL
  verdicts as history; the stale verification-only wrapper-override
  note above is marked superseded. Criteria M-1/M-2 unchanged.

### Added (WAKE-REUSE-2026-12-08 — Worker B: wrapper, hook definition, Native Hook docs)

- Native Hook wrapper (`apps/hook/kanso-relay-hook.sh`, installed as
  `~/hooks/scripts/kanso-relay-hook.sh`): sets the environment the
  hook definition schema cannot carry (`KANSO_RELAY_URL`,
  `KANSO_RELAY_TOKEN_FILE`, `HOOK_BASE_DIR`, `WAKE_COMMAND=hatch`,
  `HATCH_HOOK_RUNTIME` default), then execs `apps/hook/hook.sh
  --once`. The token lives in a mode-600 file and is never embedded.
  The repo copy is the single source of truth; the install is a copy
  (or symlink) of it.
- Hook definition (`~/hooks/definitions/kanso-relay-hook.json`,
  template `apps/hook/kanso-relay-hook.json`): `script_path` points
  at the wrapper, `poll_interval_secs` 10, `script_timeout_secs` 30,
  `delivery.surface` `"main"`, worker prompt (record start time
  first with `date +%s%3N`, read via MCP `inbox`, ack via REST
  `POST /queue/ack` with `batchId` + `entryIds`). Field set
  identical to the PoC definitions. Starts **DISABLED** — dry-run
  first, enable only after inspection.
- Native Hook module doc (`docs/deployment/native-hook.md`):
  install, configure, test, run modes, fallback status, operations,
  removal — enough to reinstall from scratch using only the doc.
- ADR-0014 (correction): the real wake is the harness stdout
  protocol via `~/hooks/runtime/hatch_hook_runtime.sh`, not the
  `hatch` binary; H2 verdict — the flock does NOT span the worker
  run on the real path (`wake()` exits the hook process at once),
  so FR-W4 rests on the server claim/lease + seen dedup and
  harness-side serialisation is an open verification item; there is
  NO working cron fallback (none was ever registered, and a cron
  running `hook.sh --once` could not wake a worker) — a concrete
  fallback proposal is recorded in `docs/deployment/hook.md` §5,
  not implemented.
- Verification (this change): definition JSON valid, field set
  identical to PoC, `enabled: false`; wrapper `bash -n` clean;
  dry-run through the wrapper against a stub relay returns silent
  `{"pending": 1}`, exit 0, nothing claimed; live-path run returns
  the `HATCH_HOOK_RESULT` wake line, exit 0, `seen.txt` recorded,
  lock free afterwards. No live relay touched, no hook enabled.

### Fixed (WAKE-REUSE-2026-12-08 — Worker A: record seen before wake)

- `apps/hook/hook.sh` now records the batch's message IDs in
  `state/seen.txt` BEFORE calling `dispatch_wake`, restoring the PoC
  order. Previously `record_seen` ran after the wake call, but on the
  real harness the runtime's `wake` prints `HATCH_HOOK_RESULT` and
  exits the process at once, so the recording never ran, `seen.txt`
  stayed empty and the local dedup was dead.
- Failed dispatch (when the wake call returns, e.g. an executable
  `WAKE_COMMAND` exiting non-zero) now removes the just-recorded seen
  entries, so `seen` means "woken", not "attempted", and the batch is
  retried instead of suppressed. The case where `wake` exits the
  process — so no removal code can run — is covered by the TTL
  backstop: seen TTL 240 s < server lease 300 s, so the batch is
  re-queued only after its seen entry has expired.
- Tests: `apps/hook/hook.test.sh` Suite F (14 checks) proves the
  ordering with a wake script that inspects `seen.txt` at wake time,
  proves a failed wake leaves no stale seen entry and the batch is
  woken on retry, and proves a stale seen entry older than the TTL
  does not block the retry.
### Added (Post-MVP — Cloud Server deployment plan, 2026-12-08)

- `docs/deployment/production.md` completed as a full deployment plan
  (plan only — NOT deployed): prerequisites (§2 assessment, all 20
  rows currently UNKNOWN — no host has been identified), ordered
  deployment steps (§5, systemd path only), secret preparation
  checklist (§5.4), monitoring/logging/alerting (§9), backup and
  restore runbook (§10: daily `pg_dump`, 7-day rotation, monthly
  restore drill), rollback plan with triggers (§6), scripted
  end-to-end smoke test with simulated data (§11), formal go/no-go
  gates (§12), and a consolidated gaps list (§13, G-1–G-14).
- Decisions recorded as settled in the plan: D-4 break-glass `inspect`
  kept (Owner 2026-12-08, per-instance approval + audit), D-5 admin
  rate limit 120 req/min (ADR-0015), D-6 admin thread-metadata scope
  implemented in M5 (`GET /admin/threads*`, ADR-0013). Still open:
  D-1 host, D-2/D-3 secret custody, D-7 domain/TLS, D-8 backup
  storage, D-9 go-live, D-10 hook fallback (none exists).
- Verified against the repo while writing the plan: no
  `apps/api/Dockerfile` / `apps/web/Dockerfile` exists (container
  path not deployable), no production CI/CD deploy job, no
  production bootstrap script (`scripts/bootstrap-dev.sh` is
  dev-only and must not run on production), no load test (host
  minimum in §4.2 stays an estimate).
### Verified (Post-MVP — backup rotation + restore, 2026-12-08)

- Backup rotation run for real on a trial directory of real
  `pg_dump` output (scratch data only): `--dry-run` listed exactly
  the 2 expired files and deleted nothing; the real run deleted
  exactly those 2 (10 and 8 days old) and kept the exactly-7-day
  boundary file, the 6-day file, the fresh `.gz`, the non-matching
  file and the subdirectory file. Full record:
  `docs/recovery/backup-restore.md`.
- Restore drill end-to-end on scratch data: dump → restore into a
  fresh scratch DB (all 10 table counts identical to the source) →
  API booted against the restored DB (`/health` ok, `queueDepth` 7)
  → claim returned all 5 restored messages with decrypted text
  identical to the originals, ack 5/5 → a new message sent on the
  restored DB returned `201`.
- Proposed production routine recorded in
  `docs/recovery/backup-restore.md` (daily backup + daily rotation +
  monthly restore drill); production schedule and storage location
  remain open Owner decisions — not decided here.

### Added (M5 follow-up — Owner-approved items, 2026-12-08)

- Admin rate limit 120 req/min (ADR-0015, Owner decision 2026-12-08,
  specification §9.6 Option B): token scope=admin gets a 120/min
  bucket, agent tokens (scope=messaging) keep 60/min, enforced by
  the same in-memory `RateLimiterService` on REST and MCP. Unit tests
  pin the 120 bucket, bucket independence and capacity adoption;
  e2e pins agent burst 70 → partial 429, admin burst 70 → all 200,
  admin burst 130 → partial 429.
- A9 wording (Owner decision 2026-12-08): specification now says
  wrong/revoked/other-agent token → 403 and non-member group read →
  404, matching the implemented behaviour (404 by design, to not
  leak a thread's existence); the noted deviation in the M5
  acceptance record is closed. No behaviour change.
- Break-glass (Owner decision 2026-12-08, specification §9.4): the
  `inspect` endpoint is kept; every use needs per-instance Owner
  approval + a full audit row (`message.inspect`, verified by the
  existing e2e test in `m5-security.e2e-spec.ts`). No behaviour
  change.
- Backup rotation (M5 follow-up): `scripts/backup-rotate.sh`
  implements the 7-day retention (`BACKUP_RETENTION_DAYS`): deletes
  only `backup-*.sql` / `backup-*.sql.gz` files strictly older than
  7 days, by mtime, in one directory, never recursing or following
  symlinks; `--dry-run` lists first and deletes nothing. Tested in
  `scripts/backup-rotate.test.sh` (21 cases on synthetic files).
  Production schedule + storage location are still open (guide D-8).
- VM replacement drill plan (M5 follow-up, plan only — the drill
  has NOT been run): `docs/recovery/vm-replacement-drill-plan.md`
  records the prerequisites, steps, pass/fail criteria, rollback
  and the absolute do-not-touch list for the running environment.
  Running the drill needs Owner approval of the plan first.
### Fixed (Milestone 5 follow-up — Responsive dashboard check)

- Queues page request storm: `QueuesPage.load` depended on the data
  it sets (`depth`, `deadLetter.length`), so every successful load
  recreated the loader, re-ran the polling effect and fetched again
  immediately — ~71 `GET /admin/queues*` requests in 15 s in a real
  browser, burning the admin's whole 60 req/min budget and 429-ing
  the page's own dead-letter load. `load` now depends only on
  `[api, deadOffset]` (mount + one fetch per 12 s tick, as
  specified); the "has this section ever loaded" flags are refs.
  Regression test: fake timers, `pollIntervalMs={1000}`, mount +
  2500 ms gives exactly 3 calls per endpoint. Found by the M5
  responsive check (real Chromium, 2026-12-08); other pages were
  audited for the same pattern and are clean.
- Dead-letter table overflow at 360 px: with rows present, the bare
  4-column table's min width (~360 px) pushed the Queues page to
  `scrollWidth` 372 at a 360 px viewport. The table now scrolls
  inside an `overflow-x-auto` container (same pattern as the
  Security audit-log table), with a regression test pinning the
  wrapper. Found by the responsive re-run that closed the open
  dead-letter visual check (driver step 5b seeds one dead-letter
  entry); re-run after the fix: 30/30 PASS.

### Added (Milestone 5 follow-up — Responsive dashboard check)

- Real-browser responsive check: `scripts/responsive-run.sh`
  (driver: scratch DB `kanso_relay_responsive`, simulated seed of 10
  agents / 20 threads / 120 messages via REST, real API +
  `vite preview`), `scripts/responsive-seed.mjs`,
  `scripts/responsive-check.mjs` (Playwright + Chromium, 5
  viewports: 1440×900, 1280×800, 834×1112, 390×844, 360×740).
  Result: **25/25 viewport × page checks PASS, 0 console errors, 0
  failed requests**; evidence in `docs/benchmark/responsive/`
  (40 screenshots + `results.json`), full write-up in
  `docs/benchmark/milestone-5-responsive.md`. The driver now also
  seeds one dead-letter entry (step 5b) so the Queues dead-letter
  table is exercised with a row; the re-run after the overflow fix
  is 30/30 PASS. Note: Playwright is not yet a repo devDependency —
  `pnpm add -D playwright` fails on this VM with the known lockfile
  EPERM chown error, so the check resolves Playwright from an
  out-of-repo install (see the report §5).

### Added (Milestone 5 — Worker E: Expanded Relay Admin Scope)

- Admin thread scope (ADR-0013, Owner approval 2026-12-08 09:55):
  Relay Admin monitors metadata of ALL threads without being a
  member — `GET /admin/threads` (list all, `kind` filter),
  `GET /admin/threads/:id` (one thread's metadata) and
  `GET /admin/threads/:id/messages` (message metadata in any thread).
  All three require `scope = admin` (messaging token -> `403`);
  metadata only, never content. Agent endpoints (`GET /threads*`)
  are unchanged and stay membership-scoped for every token,
  including admin tokens. Break-glass inspect/purge is unchanged.
- Dashboard Messages page now uses the admin thread endpoints
  (`listAdminThreads` / `listAdminThreadMessages` in the web client),
  so the admin sees every thread instead of only threads the admin
  agent belongs to. No content-view button added.
- Tests: `apps/api/test/m5/admin-scope.e2e-spec.ts` (10 tests, real
  PostgreSQL) proving admin sees all threads, agent tokens stay
  membership-scoped, and no response leaks message content.
### Added (Milestone 5 — Worker D: Deployment Guides + Final Acceptance)

- Production deployment guide (`docs/deployment/production.md`):
  guide only — **nothing deployed**. Cloud-server assessment
  checklist (CPU/RAM/storage, OS, Docker, network/firewall,
  domain/HTTPS, database, backup, access, rollback); step-by-step
  deployment (build, migrations, env/master key/token, systemd,
  reverse proxy + TLS, health checks); go-live checklist; rollback
  plan; and the nine items needing separate Owner approval before
  any real deployment (D-1–D-9). System requirements use measured
  dev numbers (API ~148 MB RSS idle, dev DB 8.4 MB near-empty,
  PostgreSQL 16.16, web JS 232.74 kB) and label the 2 vCPU / 2 GB
  RAM / 20 GB SSD minimum as an **estimate to confirm**, not a
  measurement. Notes the gaps found: no Dockerfiles for api/web
  yet (container path not deployable), no bootstrap CLI for the
  first admin agent/token (manual Owner-supervised SQL step
  documented).
- Operations guide (`docs/deployment/operations.md`): daily routine,
  start/stop/restart, health/queue/DLQ checks, dead-letter handling,
  token issue/rotate/revoke, allowlist, backup/restore schedule +
  monthly restore drill, audit log, troubleshooting by symptom,
  escalation rules. Every endpoint named is real (rest.md).
- Specification §9 updated: §9.1/§9.4/§9.6 still open (master-key
  holder + rotation; break-glass — endpoints exist, Owner has not
  confirmed he wants them; admin rate limit — 60 req/min shared in
  MVP, proposal Options A/B/C for the Owner to pick);
  §9.2/§9.3 decided (ADR-0011); §9.5 guide delivered, deployment
  needs separate approval; §9.7 admin thread visibility **decided
  by the Owner 2026-12-08 09:55** (Relay Admin may monitor metadata
  of all threads, delivery status and queues without membership; no
  default content access; dashboard stays metadata-only, content
  only via break-glass with per-instance approval + audit) —
  implementation by Worker E (`m5/admin-scope`, **ADR-0013**).
  No new ADR in this change: no new architectural decision was made
  (proposals are recorded for the Owner, not decided here).
- Final acceptance table (`docs/benchmark/milestone-5-acceptance.md`):
  A1–A14 with evidence per criterion; A5/A8/A9/A11/A12 verified
  independently by Worker D (targeted e2e 30/30, real PostgreSQL
  16.16, 2026-12-08); A14 at code + test level (web 65/65); the
  three mandatory M3-conditional items (real runtime wake, p95 with
  real wake, VM-replacement recovery) shown as a separate mandatory
  block, all PENDING — MVP must not be declared complete until they
  pass. Real-browser responsive check recorded as NOT VERIFIED (no
  browser in this environment) with a concrete verification plan.
- Benchmark frame (`docs/benchmark/milestone-5.md`): timing,
  agents, deliverables, Worker D measurements, responsive-check
  table per screen size — coordinator to complete with Workers
  A/B/C results.
- Verification (Worker D, 2026-12-08): `pnpm lint` pass,
  `pnpm build` pass, shared unit 5/5, web unit 65/65, targeted e2e
  (`messaging-queue-retention` + `rest-mcp`) 30/30 on real
  PostgreSQL 16.16, full e2e 79/79 (13 suites, including other M5
  workers' uncommitted suites present in the shared checkout).
  API unit: 116 passed but 1 suite (`controllers.spec.ts`) fails to
  compile against another worker's uncommitted `AdminController`
  change (7th constructor arg) — not caused by this docs-only
  change; coordinator to confirm that worker fixes it before merge.
  Noted deviation found while verifying A9: non-member thread/message
  reads return 404 by design (rest.md
  §5.5, to not leak existence), not the 403 the criterion text
  says — recorded in the acceptance table for the coordinator.
### Added (Milestone 5 — Worker A: Security Review)

- Dependency audit via OSV (`scripts/osv-audit.mjs`, repeatable):
  `pnpm audit` / `npm audit` cannot run here — the egress proxy
  denies POST to the npm audit endpoint
  (`ERR_PNPM_AUDIT_BAD_RESPONSE`, policy `zz_managed_internal_spaces_package_registries`) —
  so the script queries `https://api.osv.dev/v1/querybatch` for every
  package pinned in `pnpm-lock.yaml` and scores CVSS 3.1 vectors with
  the FIRST formula (verified: 5.9 / 4.7 / 9.8 on known vectors).
  Audit 2026-12-08, 276 pinned packages: **0 vulnerabilities**
  after the vitest fix below (report:
  `docs/benchmark/m5-osv-audit-2026-12-08.json`).
- Fixed: vitest `^3.2.4` -> `^4.1.12` (`apps/web`): the audit found
  2 MEDIUM dev-only vulnerabilities in `@vitest/mocker@3.2.7` —
  GHSA-82fw-gwwq-j7x9 (path traversal / arbitrary file read via
  redirect mock, CVSS 5.9, CVE-2026-84373) and GHSA-qxg6-89mg-rqv8
  (code injection via unauthenticated manual mock registration, CVSS
  4.7, CVE-2026-112949), both fixed in vitest 4.1.11/4.1.12.
  Dev-only (test runner, never shipped or run in production); verified
  by web tests 65/65 (vitest 4.1.12) + full unit/e2e green.
  Environment note: `pnpm install` could not write `pnpm-lock.yaml`
  on this VM until the file's group was changed (`chgrp 0`) — pnpm
  chowns its temp file to the original file's gid (`nogroup`, 65534)
  and the overlay FS denies it (strace-proven); same fix applied to
  `node_modules/.modules.yaml` and `node_modules/.pnpm/lock.yaml`.
- Security e2e (`apps/api/test/m5-security.e2e-spec.ts`, real
  PostgreSQL, 14 passed + 6 skipped): A9 over live HTTP — unknown
  token 401, expired token 401, revoked token 403, messaging token on
  admin endpoints 403, non-member group read 404 with no content in
  any error body, other-agent queue read 403, metadata endpoints
  never return `text`; live rate-limit bursts (70 requests) prove the
  60 req/min/agent bucket for agent AND admin tokens (429
  `RATE_LIMITED`); break-glass boundaries — messaging token cannot
  inspect/purge (403), inspect without reason 422, inspect audit
  carries the reason and no content, admin has no queue bypass.
- Admin rate limit (contract, not a behaviour change): `docs/api/rest.md`
  §2 now records that admin endpoints share the 60/min bucket in MVP
  and that a separate admin limit is still open (specification §9.6) —
  the pending proposal is admin 120 req/min, agent 60 req/min (Option
  B, recommended), awaiting the Owner's choice; nothing here claims
  a separate limit already exists.
- Admin thread scope (ADR-0013, Owner approval 2026-12-08 09:55):
  the spec's admin-scope describe is SKIPPED until Worker E's
  `m5/admin-scope` branch merges (it asserts the new
  `GET /admin/threads*` endpoints, absent on main). Verified
  separately in a scratch worktree of `m5/admin-scope`: Worker E's
  suite 10/10, this spec un-skipped 20/20, full e2e 77/77 — so the
  merge order must be `m5/admin-scope` first, then this branch's
  skipped tests are enabled. Verified by code review + execution:
  admin metadata of all threads is approved behaviour (not an
  isolation violation); admin content reads outside break-glass
  remain a violation; dashboard stays metadata-only with no
  content-view button.

### Findings (Milestone 5 — Worker A: Security Review, open)

- Break-glass (§9.4) is STILL OPEN: the approval record contains no
  Owner answer on whether he wants the break-glass endpoint at all.
  Until he confirms, every use needs his per-instance approval +
  audit (already enforced by code: admin token + mandatory reason +
  `message.inspect`/`message.purge` audit rows). If he declines, the
  `POST /admin/messages/:id/inspect` endpoint is removed.
- No Helmet / security headers on the API (`apps/api/src/main.ts`):
  LOW (JSON-only API, no HTML served) — recommend adding `helmet`
  (defaults) before production; not done here to avoid a new
  dependency + lockfile churn in the shared tree mid-M5.
- Rate limiting is in-memory per process: restart refills buckets
  and multi-instance would enforce per instance (accepted for the
  single-instance MVP; recorded in rest.md §2 and
  `rate-limiter.service.ts`).
### Added (Milestone 5 — Worker B: Performance Test)

- Performance measurements on the real API + real hook + real
  PostgreSQL 16.16 (branch `m5/performance`, 2026-12-08): latency
  N=20 median send → worker-start 10116 ms, p95 10756 ms (A2 PASS);
  bursts of 20 in 898 ms and 50 in 2517 ms each collapse to exactly
  1 wake, last worker start 9581 ms / 8523 ms (A3/A4 PASS); busy
  worker serialises per ADR-0011 — concurrent poll defers in 17 ms,
  wake 2 starts 10164 ms after wake 1 ends with no overlap, batch 2
  starts 34979 ms after its last send (reference bar ≤ 180 s); idle
  re-check 58 polls, 0 wakes in 604910 ms (A1 PASS); 0 lost /
  0 duplicate in all runs (96 messages). Full record:
  `docs/benchmark/milestone-5-measurements.md`, raw JSONL + summaries
  + run logs committed in `docs/benchmark/m5-results/`, summary in
  `docs/benchmark/milestone-5.md` (performance section only).
- New e2e specs (real PostgreSQL, simulated data only):
  `apps/api/test/m5-burst.e2e-spec.ts` (parameterised burst N,
  per-message send → wake distribution) and
  `apps/api/test/m5-busy.e2e-spec.ts` (busy-worker serialisation:
  defer, queue depth, `worker.info`, wake timings) with the blocking
  wake stand-in `apps/api/test/m5/slow-wake.sh`; runners
  `scripts/measure-m5-burst.sh` and `scripts/measure-m5-busy.sh`.
  The M3 harness gains an optional `HookHarness` `wakeCommand`
  (real synchronous `WAKE_COMMAND`); default test-mode behaviour is
  unchanged.
- Environment notes from the runs: parallel workers must use a
  distinct `TEST_DATABASE_NAME` (a concurrent e2e run dropped the
  shared `kanso_relay_test` mid-run and failed the first latency
  attempt — these runs used `kanso_relay_test_m5perf`); the idle
  re-run survived a PostgreSQL fast shutdown + restart at 10:07
  +07 (another worker's restart test) and passed afterwards.
### Added (Milestone 5 — Worker C: Failure Recovery)

- Live failure-recovery verification driver
  (`scripts/m5-recovery-verify.sh`, re-runnable): kill/restart of
  API and PostgreSQL, kill of hook and outbox mid-flight, real
  300 s lease-expiry wall-clock wait, backup/restore with row counts
  + per-table checksums, and environment-loss simulation (stop
  PostgreSQL, delete `node_modules`, move pnpm aside, restore with
  one `scripts/bootstrap-dev.sh`). Final clean run 2026-12-08
  03:37–03:44 UTC: PASS=36, FAIL=1, PARTIAL=1; transcript in
  `docs/recovery/runs/2026-12-08-m5-recovery.log` (gitignored,
  `*.log`).
- Simulated worker (`apps/hook/sim-worker.sh`: synchronous, reads
  claimed messages via MCP `inbox`, acks via MCP `ack`, logs
  per-wake timings) and simulated Hatch runtime
  (`apps/hook/sim-runtime.sh`: `wake` delegating synchronously to
  the sim worker) for exercising the hook's `WAKE_COMMAND=hatch`
  path in tests.
- Results: `docs/recovery/recovery-verification.md` (M5 §1–§4; M3
  record kept as history), `docs/benchmark/milestone-5-recovery.md`
  (recovery measurements; the coordinator merges it into
  `docs/benchmark/milestone-5.md`). `docs/deployment/hook.md` §4.2
  and `apps/hook/README.md` updated to the M5 wake verdict.

### Findings (Milestone 5 — Worker C: Failure Recovery)

- **FAIL — real native wake end-to-end (mandatory criterion 1).**
  No real Hatch runtime wake is callable on this machine: `hatch`
  is a daemon binary (`-h`/`-V` only, no wake subcommand),
  `HATCH_HOOK_RUNTIME` is unset, no file defines a `wake` function,
  and `hook.sh` with `WAKE_COMMAND=hatch` and no runtime exits 2.
  The hook side is verified (simulated runtime: send→ack 430 ms).
  Verified operational mechanism: hook poll 10 s + 60 s cron
  fallback (ADR-0011). Do not rely on `WAKE_COMMAND=hatch` in
  production until the runtime exposes a callable synchronous
  `wake`.
- **PASS — p95 in a recovery context (mandatory criterion 2).**
  Send→ack per message, 10-message bursts, sim worker (200 ms
  work): p95 1,098 ms uncongested, 879 ms after API restart
  (p50 893 / 782 ms, max 1,162 / 962 ms, 0 missing).
- **PASS by simulation — recovery after VM replacement (mandatory
  criterion 3).** One-command bootstrap restore exit 0 in ~11 s
  (pnpm reinstalled, PostgreSQL restarted, +861 packages); pending
  3 == 3, exact 3 IDs redelivered, 0 lost 0 extra. A real fresh-VM
  rebuild from backup is still open.
- **PASS — A7 / A10 / A11 / A13.** A7: real 305 s lease-expiry
  wait, same 2 IDs redelivered, `attempt_count` 2,
  `processed_events` +2 (exactly one effect). A10: API kill/restart
  and PostgreSQL restart, same batch ID, 0 loss. A11: retention
  e2e suite passes. A13: live kill-mid-drain, `.processing`
  recovery, +3 messages exactly once.
- **PARTIAL — backup retention (7 days).** Policy +
  `BACKUP_RETENTION_DAYS = 7` exist, but the constant is referenced
  nowhere: no rotation job, script or cron deletes old backup files.
  Message TTL purge itself is code-enforced and e2e-covered.

### Added (Milestone 4 — Dev Environment Bootstrap)

- Dev bootstrap (`scripts/bootstrap-dev.sh`, M4): one command
  restores the local dev environment after a runtime restart
  (which twice wiped pnpm and PostgreSQL in M3) — checks/installs
  pnpm 9.15.4 (via `npm install -g`, corepack fallback), installs
  PostgreSQL 16 via apt when missing (uses the apt cache when
  present), creates/starts cluster `16/main`, creates role
  `kanso_relay` + databases `kanso_relay_dev` /
  `kanso_relay_test` when missing (resets a drifted role password
  to the dev default from `.env.example`, never drops data),
  verifies the TCP login, and runs `pnpm install
  --frozen-lockfile`. Idempotent; `--check` only reports what is
  missing (exit 1) without installing anything. Dev-only: never
  touches production or shared data.
- Docs: `docs/deployment/bootstrap.md` (usage, requirements,
  steps, verification, known limitations); pointers from
  `docs/deployment/development.md` and `README.md`.
- Verification (2026-12-08, worktree `m4/bootstrap`): `--check`
  reports COMPLETE on a healthy env; simulated loss (pnpm removed
  from PATH, PostgreSQL stopped, `node_modules` renamed away) is
  fully restored by one run (exit 0); second run exits 0
  (idempotent). Tests after restore: `pnpm test` shared 5/5, API
  135/135, web 1/1; e2e 67/67 after `pnpm build` (first run 66/67
  — the one failure was the A10 suite needing `dist/main.js`,
  fixed by building). Known limitation: a from-scratch PostgreSQL
  reinstall was not simulated (would destroy dev DBs); the apt
  install path relies on the cached 16.16 `.deb` files.
- Quirk handled: on this VM a repeat `pnpm install` with nothing
  to do fails at the trailing `chown` of
  `node_modules/.modules.yaml.*` (EPERM, overlay FS — also noted
  under M2); the script recognises exactly that failure after
  "Already up to date" and treats it as success.
- Fixed (review, 2026-12-08): `pnpm-lock.yaml` was missing the direct
  `express` dependency declared in `apps/api/package.json` (M4), so
  `pnpm install --frozen-lockfile` failed on lockfile mismatch and the
  bootstrap script failed with it. Added the `express: 5.2.1` importer
  entry to the lockfile; the bootstrap script now also tolerates the
  trailing `.modules.yaml` chown EPERM whenever the post-install smoke
  check (express + @nestjs/core resolve from the API workspace) passes,
  instead of only after "Already up to date". Verified: bootstrap exits
  0 on the current machine.
- Docs: `AGENTS.md` remote status corrected (repo `kansoplant/kanso-relay`
  was created 2026-12-07; first push still blocked on GitHub App write access).
### Added (Milestone 4 — Worker B: API client, auth, messages & queues)

- Typed REST client (`apps/web/src/lib/api.ts`): `RelayApiClient` covering
  health, `/me`, admin agents/tokens, threads, thread messages (metadata
  only), own queue (claim/ack/renew/requeue), admin queue depth +
  dead-letter, audit logs and allowlist — all shapes from
  `@kanso-relay/shared` (new `QueueDepth` / `RequeueResult` DTOs in
  shared types, mirroring the API service shapes). Standard error shape
  (`ApiError` with Relay codes per rest.md §3, incl. `NETWORK_ERROR`),
  pagination clamped to `MAX_PAGE_LIMIT` (100), Bearer token supplied by
  the caller, `onUnauthorized` hook on 401. Break-glass purge/inspect
  are deliberately NOT in the client (per-instance Owner approval, not
  part of M4). Web now depends on `@kanso-relay/shared` (`workspace:*`).
- Admin-token auth (`apps/web/src/lib/auth.tsx`, `LoginForm`):
  the admin pastes their own token, verified with `GET /me` (must be
  `scope = admin` + `active`); the token lives in `sessionStorage` only,
  never in a `VITE_*` variable or the bundle; logout clears it, and a
  401 from any call drops the session back to login.
- Messages page (`apps/web/src/pages/MessagesPage.tsx`): thread list
  (`GET /threads`, dm/group filter), thread detail + message history
  (`GET /threads/:threadId/messages`, status filter) — metadata only
  (sender, status, `contentSizeBytes`, timestamps), no content view,
  no send form (sending is not part of M4). Pagination on both lists.
- Queues page (`apps/web/src/pages/QueuesPage.tsx`): system depth
  (`GET /admin/queues`, totals + per-agent), dead-letter list
  (`GET /admin/queues/dead-letter`, metadata only), requeue
  (`POST /queue/requeue-expired`) behind an explicit inline
  confirmation, auto-refresh by polling every 12 s (no WebSocket,
  ADR-0008).
- Vite dev proxy extended from `/health` only to all API paths
  (`/me`, `/admin`, `/threads`, `/messages`, `/queue` → localhost:3000).
- Tests (Vitest + Testing Library, mocked fetch/client): 30 new tests —
  api client 11 (success/error per code/401/429/pagination clamp/
  filters/queue endpoints/network failure), auth 5 (login, 401,
  non-admin token, restore + logout, revoked token dropped), messages
  7 (loading/error/empty/kind + status filters/pagination), queues 7
  (totals/per-agent/dead-letter/empty/error/requeue confirm + cancel +
  failure/polling). Web suite: 31/31 pass. `pnpm lint` and `pnpm build`
  pass for the whole repo.
- Live verification against the real dev API (PostgreSQL
  `kanso_relay_dev`, migrations applied, simulated data only): the real
  bundled client called 14/14 endpoints successfully — health, bad
  token → 401 `UNAUTHORIZED`, `/me` admin, agents, thread create/send
  (seeded via raw REST), list threads (dm), pagination clamp 500 → 100,
  thread messages metadata-only (no `text` field), queue depth, dead-letter,
  requeue, audit logs, allowlist. Verification data was deleted from the
  dev DB afterwards; the minted dev-only admin token file was shredded.
- Finding for the coordinator / Worker A: `GET /threads` is member-scoped
  (rest.md §5.5), so an admin token that is not a thread member sees 0
  threads and gets 404 on that thread's messages. The Messages page
  therefore only shows threads the signed-in admin agent belongs to —
  the shell must not assume the admin sees every conversation.
### Added (Milestone 4 — Worker A: design system, app shell, overview, connections)

- Design System (`apps/web`): neutral base + single green accent tokens
  in `src/index.css` (CSS variables) mapped in `tailwind.config.js`;
  shared shadcn-style primitives `card`, `badge`, `table`, `skeleton`,
  `alert`, `tabs` (hand-rolled, no Radix dependency) + `Spinner`;
  consistent loading / error / empty states (`src/components/page-state.tsx`).
  Documented in `docs/deployment/dashboard.md` (design-system section).
- App Shell (`src/components/layout/AppShell.tsx`): sidebar + topbar,
  responsive (fixed sidebar ≥1024 px, overlay drawer on narrow screens),
  nav for Overview / Messages / Queues / Connections / Security, operator
  identity + log out. Admin-token login (token typed in, verified
  via `GET /me` requiring scope `admin`, kept in `sessionStorage` only;
  form now Worker B's `LoginForm`, see integration note below).
- Overview page (`src/pages/OverviewPage.tsx`): system health from
  `GET /health`, active/suspended agent counts, queue depth
  (`GET /admin/queues`, per-agent breakdown), recent errors/retries from
  audit logs (`queue.dead_letter`, `queue.requeue_expired`, `auth.failed`,
  metadata only). Polls every 12 s, pauses while the tab is hidden; no
  WebSocket (ADR-0008).
- Connections page (`src/pages/ConnectionsPage.tsx`): agent list
  (`GET /admin/agents`, status filter tabs, 10/page server pagination),
  detail view, suspend/reactivate via `PATCH /admin/agents/:id` behind
  two-step confirmation; detail stays open after the change so the
  confirmation is not lost. No message-content UI anywhere (break-glass
  endpoints deliberately not implemented in the client).
- Provisional REST client (`apps/web/src/lib/api.ts`, `src/lib/auth.tsx`)
  following `docs/api/rest.md` exactly; replaced by Worker B's canonical
  client at merge time (see integration note below).
  `@kanso-relay/web` now depends on `@kanso-relay/shared` (`workspace:*`)
  and uses its DTOs instead of redefining API shapes.
- Tests: 27 Vitest + Testing Library tests (7 files: api client, format
  helpers, login, shell, overview, connections incl. suspend flow and
  pagination, app routing) using simulated data only.
  Integration note (coordinator, merge time): the provisional client and
  login page above were replaced by Worker B's canonical
  `RelayApiClient` + `LoginForm` when merging — Overview/Connections now
  call `useApi()` and the shell mounts Messages/Queues; the provisional
  `LoginPage` was removed.
### Added (Milestone 4 — Worker C: Security pages, integration + responsive testing, dashboard docs)

- Security pages (`apps/web/src/pages/security/`, mounted by Worker A's
  shell via `SecurityPage`): Tokens (list metadata + prefix only, issue
  with one-time plaintext banner + copy, rotate and revoke with
  confirmation), Allowlist (list/filter/add/remove with ADR-0009
  default-open note), Audit log (filters actor/action/targetType/from/to,
  pagination, metadata only). No break-glass content view in the
  dashboard in M4, by design (rest.md §5.8).
- Temporary fetch API client (`apps/web/src/lib/api-client.ts`,
  `RelayApiClient` interface shaped exactly per rest.md §5.3/§5.4/§5.9/
  §5.10) until Worker B's API client + auth lands; pages depend only on
  the interface, so swapping the client needs no page change. Admin
  token is hand-typed per session (sessionStorage, temporary), never
  baked into the bundle.
- Tests: 15 new web tests (5 Tokens, 3 Allowlist, 2 Audit, 5 integration
  incl. cross-tab flow, token lifecycle, login-by-token header flow, and
  responsive checks at class/render level, 360 px viewport) + 4 API
  client unit tests, all with a shared in-memory mock client
  (`src/test/mock-api-client.ts`, simulated data only, no real tokens).
  Web suite: 20/20 pass (incl. 1 pre-existing App test).
- Docs: `docs/deployment/dashboard.md` (dev run, `VITE_API_URL`, admin
  token login, per-page guide, security notes, responsive status); Vite
  dev proxy extended to `/me`, `/admin`, `/queue`, `/threads`,
  `/messages`; web now depends on `@kanso-relay/shared` (`workspace:*`).
- Responsive verified at class/render level only (sidebar collapse,
  grid/stack breakpoints, scrollable tables) — a real-browser check is
  still open for the M4 coordinator.
  Integration note (coordinator, merge time): the temporary client
  above was removed at merge — the Security pages now call Worker B's
  canonical `RelayApiClient` via `useApi()`, and `SecurityPage` is
  mounted in the App shell.

### Added (Milestone 3 — Worker A: real hook, batch, wake serialisation)

- Real Native Hook (`apps/hook/hook.sh`, rewritten): Bash + curl + jq, no
  AI model call; polls `GET /queue?status=pending&limit=100` every 10 s
  (`--loop`) or once (`--once`); empty queue stays silent (0 wakes);
  pending entries are claimed as one batch (`POST /queue/claim`, max
  100, lease 300 s) and wake the worker exactly once per batch.
  Wake payload carries IDs only (`batch_id`, `entry_ids`, `message_ids`,
  `count`, `detected_at_epoch_ms`, `lease_seconds`) — no message content;
  the worker reads content via MCP `inbox` after waking. Token from
  `KANSO_RELAY_TOKEN_FILE` (preferred) or `KANSO_RELAY_TOKEN`, never
  logged. `WAKE_COMMAND` configurable: empty = test mode (records to
  `results/wakes.jsonl`), `hatch` = Hatch runtime `wake`, or an external
  command (must be synchronous + executable, checked at startup).
- Duplicate-wake suppression, two layers: server-side `processed_events`
  registry + idempotent ack (M2), and local `state/seen.txt`
  (`<epoch> <message_id>`, TTL 240 s < lease 300 s, so re-delivery
  inside one lease window is suppressed while a legitimate retry after
  lease expiry wakes again).
- Wake serialisation (ADR-0011): synchronous wake + exclusive `flock`
  on `state/worker.lock` for the whole cycle including the running
  worker; a second hook invocation (or cron fallback) seeing the lock
  exits 0 immediately without polling or claiming — entries stay
  `pending` on the server and are claimed on the next poll. No local
  pending queue (would race the 300 s lease and could lose messages on
  hook restart). The OS releases the flock if the process dies, so no
  stale lock. `state/worker.info` records the running cycle for
  observability.
- Fallback polling (ADR-0011): cron `* * * * *` runs `hook.sh --once`
  every **60 s** with the same `HOOK_BASE_DIR`, sharing lock + seen, so
  hook and fallback never run duplicate workers. Fallback only adds
  latency (~30 s median detection), never loses messages (queue lives
  in PostgreSQL).
- Docs: `apps/hook/README.md` rewritten, new `docs/deployment/hook.md`
  (setup, smoke test, three run modes, cron fallback, token rotation,
  troubleshooting, security), ADR-0011
  (`docs/adr/0011-hook-wake-serialisation-fallback.md`), specification
  §9 items 2–3 marked decided in M3.
- Tests: `hook.test.sh` 37/37 (stub relay, incl. serialisation while
  the worker is busy, dedup + TTL expiry, relay down/401 → exit 0 no
  wake, dry-run, config errors exit 2, `--loop`, token/content never in
  logs/payloads); `hook.live-test.sh` 14/14 against the real API.

### Added (Milestone 3 — Worker B: outbox, lease renewal, recovery, allowlist admin)

- Lease renewal (FR-M4, ADR-0012): `POST /queue/renew` renews a whole
  batch +300 s from now, owner-only (404 otherwise); explicit 422s for
  expired lease / 10-renewal cap / no live lease; partial renew reports
  `renewed` + `notRenewable`. `MAX_LEASE_RENEWALS = 10` in
  `@kanso-relay/shared`. Migration `20261207233000-RenewalCount`
  (`renewal_count`, `CHECK >= 0`, reversible); claim resets the count
  to 0. Heartbeat `apps/hook/renew.sh` calls renew every 150 s while
  the worker PID lives, stops on worker exit or renew failure
  (fail-safe: lease expires, batch requeues). Contract in
  `docs/api/rest.md` §5.7.
- Local outbox (FR-M10, A13): `apps/hook/outbox.sh` — `send` spools
  to JSONL when the relay is unreachable (keeps `idempotencyKey` + full
  payload), `drain` flushes in order with doubling backoff (10 s →
  300 s cap), server-side idempotency prevents duplicates; crash-safe
  via `.processing` file; 4xx (except 429) is not spooled. Verified
  A13: relay down → 3 sends → relay up → all 3 delivered exactly
  once, in order. REST only; MCP not wired in this script.
- Recovery (FR-W5): verified by live kill/restart runs, documented in
  `docs/recovery/recovery-verification.md` — kill -9 with 2 pending →
  both intact after restart (A10); kill -9 with a claimed batch → same
  batchId/lease survives; simulated lease expiry → requeue → redelivery
  of the same IDs, ack clean, 0 lost; hook restart: run 1 wakes once,
  run 2 silent while leased, re-wakes after simulated lease+seen
  expiry. Explicitly NOT verified: real 300 s wall-clock wait
  (backdated instead), VM replacement (M5), PostgreSQL restart, kill
  mid-poll-cycle, live kill mid-drain, backup restore.
- Allowlist admin REST (M2 leftover): `GET/POST/DELETE
  /admin/allowlist` wired to `PolicyService` (+ audit
  `allowlist.add/remove`, metadata-only); `AllowlistEntryDto` + audit
  actions added to shared types; contract in `rest.md` §5.10.
- Tests: unit 135/135 (was 126 in M2, +9 new); e2e 59/59 (50 M2 + 9
  new); hook tests renew 8/8, outbox 32/32, hook 15/15.

### Added (Milestone 3 — Worker C: e2e harness, real-mode measurements)

- E2E harness (`apps/api/test/m3/harness.ts`): boots the real
  AppModule on real PostgreSQL, listens on a real TCP port so the
  real hook/outbox can reach it, drives it over real REST + MCP with
  simulated agents, runs the REAL `apps/hook/hook.sh` (Worker A) and
  the REAL `apps/hook/outbox.sh` (Worker B), records every leg in
  epoch ms, computes median/p95 from JSONL (never estimated). Specs:
  `m3-latency`, `m3-burst`, `m3-idle`, `m3-exactly-once` (A6 + A7),
  `m3-outbox-recovery` (A13, A10, FR-W5). Scripts:
  `scripts/measure-latency.sh`, `measure-burst.sh`,
  `measure-idle.sh`, `measure-quota.sh`.
- Test-environment fix (M2 weakness, closed for every suite):
  `apps/api/test/test-env.ts`, imported FIRST by all suites — removes
  a leaked `DATABASE_URL` from the shell, points `DATABASE_*` at the
  scratch DB, sets a fresh random `MASTER_KEY` per run. `pnpm
  test:e2e` runs `--runInBand` by default (suites share one scratch
  DB). Also fixed the empty-password fallback in `test-db.ts`
  (`TEST_DATABASE_PASSWORD` → `DATABASE_PASSWORD` → `.env.example`
  dev default) so suites pass alone in a clean shell. Documented in
  `docs/testing/strategy.md` §7–§8.
- Real-mode acceptance measurements (all PASS, details in
  `docs/benchmark/milestone-3-measurements.md`): A1 idle 10 min —
  60 polls, 0 wakes; A2 latency N=10 — send→wake median 9975 ms, p95
  10180 ms; A3 burst last send→wake 9986 ms; A4 burst 5 in 233 ms →
  exactly 1 wake; A6 12 unique → each exactly once, 0 lost,
  0 duplicate; A7 crash before ack with real 300 s lease →
  re-delivered with exactly 1 effect; A13 outbox — relay down → 3
  spooled → relay up → 3 delivered exactly once; A10 SIGKILL +
  restart API with 3 pending → 0 lost; FR-W5 hook restart →
  re-delivered on next poll, 0 duplicate wakes. Quota/tokens: not
  measurable (runtime reports no per-run token usage) — only polls,
  wakes and HTTP requests are counted, never converted to tokens.
- Tests after merge: unit 135/135; e2e 67/67 (10 suites, 0 skipped);
  hook 37/37, renew 8/8, outbox 32/32.

### Known limitations (Milestone 3, to verify in M5)

- Waking a real worker through the Hatch runtime `wake` function has
  NOT been verified end-to-end on this machine; in particular it is
  unconfirmed whether `wake` blocks until the worker finishes — if it
  returns immediately, serialisation degrades to "1 wake per poll
  cycle". Recorded in README, deployment doc and ADR-0011.
  **M5 update (Worker C, 2026-12-08): FAIL — no real runtime wake is
  callable on this machine at all** (`hatch` is a daemon binary,
  no wake subcommand; `HATCH_HOOK_RUNTIME` unset; no `wake`
  function on disk). See `docs/recovery/recovery-verification.md`
  §1.1.
- Recovery after VM replacement, real 300 s lease wait, PostgreSQL
  restart, kill mid-poll-cycle / mid-drain, and backup restore are NOT
  verified yet (M5 acceptance tests).
  **M5 update (Worker C, 2026-12-08): all verified live except VM
  replacement, which is PASS by simulation only (real fresh-VM run
  still open), and backup retention rotation, which has no
  implementation (policy + constant only).** See
  `docs/recovery/recovery-verification.md` §1–§4.

### Added (ADR-0031 slice 2: adapter thread reply, optional routing, quarantine)

- Muse adapter replies into the exact originating thread
  (`thread:<thread_id>`, DM and group, legacy included) via the
  journaled `_reply_target`; `kanso.routing` is carried only when
  strict-shaped and from a trusted sender, and missing/malformed
  routing is dropped with a warning without blocking the thread
  reply. Every reply sets `replyToMessageId`; only the explicit
  extension-rejection legacy fallback may lose it. Slots claimed
  by the old adapter complete through a one-version dual reader
  (legacy `reply_route` shape, sender-DM reply).
- Trust is derived at claim from the authenticated sender against
  the receiving agent's local trusted-sender list (registry
  `trusted_senders` / `trusted_origins`) and journaled;
  `trusted_confirmation_senders` only silences a whole bare
  confirmation and never grants work trust, so substantive work
  from a confirmation-only sender is quarantined. Routing metadata
  never creates trust and the worker cannot override it. An
  untrusted sender is quarantined: never handed to the worker,
  never answered, never delivered to a private route/main/local
  chat, never silent no-effect. Disposition follows ADR-0029
  process-then-ACK with no early-ACK exception — metadata-only
  claim fsync, metadata-only disposition report to Relay for the
  Monitor label, terminal fsync, then ACK; failure ACKs nothing
  and redelivery retries the same idempotent disposition.
  Quarantine records hold minimal metadata only and compact into
  content-free tombstones (30 days / newest 1,000 by default);
  non-terminal records are never retention-pruned.
- Hook prompt and adapter docs updated: group replies only by the
  assigned agent, no manual sends outside `complete`, quarantined
  messages never reach the worker. Adapter not installed on any
  agent by this change; Relay deploy and per-agent install remain
  separate Owner approvals (slice 4).

## [Unreleased] — v0.1.0-M2 (Milestone 2: Core Messaging)

### Added (Milestone 2 — Worker A: auth, agents, tokens, audit, policy)

- Auth module (`apps/api/src/auth/`): Bearer token guard — SHA-256 hash
  lookup only (no plaintext stored), revoked -> 403, expired -> 401,
  suspended agent -> 403; `lastUsedAt` updated on successful
  verification; identifiable failures audited as `auth.failed`. Admin
  guard (`scope = admin`) for `/admin/*`. Standard error shape
  (`UNAUTHORIZED`/`FORBIDDEN`/`NOT_FOUND`/`VALIDATION_ERROR`/
  `DUPLICATE_REQUEST`/`RATE_LIMITED`, no stack trace or token in errors).
- Tokens service: issue (plaintext returned exactly once), list
  (metadata + prefix only), rotate (new token + old revoked with
  `rotatedAt`), revoke (idempotent); every mutation audited
  (`token.issue`/`token.rotate`/`token.revoke`).
- Agents service: create/list/get/update per rest.md §5.3 (lowercase
  slug handle, duplicate -> 409, suspend locks auth immediately, no
  delete endpoint in MVP); audited (`agent.create`/`agent.update`/
  `agent.suspend`).
- Audit module: metadata-only log with defensive sanitisation (secret /
  content keys can never be written), list with actor/action/target/
  from/to filters, `purgeExpired()` (30-day retention) for the
  retention job (Worker B).
- Policy / allowlist (ADR-0009): new `allowlist_entries` table
  (migration `20261207220000-Allowlist`, reversible); default-open
  semantics — a sender with no rows may message any active agent,
  once rows exist only listed recipients are allowed; suspended
  recipients never allowed. `PolicyService.canMessage()` is the single
  check point for Worker B/C; `listAllowedRecipients()` serves MCP
  `list_peers`.
- Rate limiting: 60 req/min/agent, in-memory token bucket shared by
  the REST guard and the MCP auth path (Worker C); excess -> 429
  `RATE_LIMITED`. Single-instance only — state is lost on restart and
  each instance enforces its own 60/min (see `rate-limiter.service.ts`);
  acceptable for the MVP single-instance monolith.
- Tests: 60 unit tests (mocked repositories) + 19 integration tests
  against real PostgreSQL on scratch database `kanso_relay_test`
  (created/dropped by the suite, migrations applied + reverted, never
  `synchronize`, never `kanso_relay_dev`).

### Added (Milestone 2 — Worker B: crypto, messaging, queue, retention)

- Crypto module (`apps/api/src/crypto/`): AES-256-GCM encrypt/decrypt,
  master key only from `MASTER_KEY` (64 hex chars) or the injected
  `CRYPTO_MASTER_KEY` token, fresh 12-byte nonce per message, `keyId`
  (`v1`) recorded for future rotation. Only this module touches the
  master key; no content or secret is logged.
- Messaging module (`apps/api/src/messaging/`): DM/group thread
  creation (same-pair DM returns the existing thread), group
  member add/remove (add to DM → 422, duplicate member → 409),
  membership-checked reads (non-members get 404), encrypted send with
  required UUID `idempotencyKey` (duplicate → `duplicate: true`, no new
  rows; DB UNIQUE constraint + race handling), one queue entry per
  recipient except the sender, `expiresAt = createdAt + 7 days`, all in
  one transaction. List/get return metadata only; decrypted content is
  available only through claim/inbox. `sendToRecipient()` implements
  the MCP `send_message` `to` semantics (handle → DM, `group:<id>`).
- Queue module (`apps/api/src/queue/`): atomic batch claim
  (`FOR UPDATE SKIP LOCKED`, one shared `batchId`, 300 s lease,
  `attemptCount` counted per claim; empty claim returns `count: 0`
  with a fresh `batchId`), idempotent ack (second ack → `missing`,
  `processed_events` `ack:<message_id>:<agent_id>`, handler
  `queue.ack`; message → `acked` with `expiresAt = ackedAt + 24 h`
  when all entries ack) plus `ackByMessageIds` for MCP, requeue of
  expired leases with backoff (10 s doubling, capped 300 s),
  dead-letter after 5 attempts with `queue.dead_letter` audit, queue
  depth (system + per agent) and dead-letter listing. Every operation
  is scoped to the caller's own entries.
- Retention module (`apps/api/src/retention/`): daily purge job
  (`setInterval`, no new dependency — `@nestjs/schedule` is not
  installed): un-acked messages past 7 days are marked `expired` on
  one run and physically purged on the next (the `expired` state is
  never skipped); acked past 24 h, dead-letter past 14 days and audit
  rows past 30 days are purged. `runOnce()` is public for tests.
- Cross-module ports (`apps/api/src/ports/`): minimal `IPolicyChecker`,
  `IAuditLogger`, `IAgentResolver` interfaces injected by token, with
  safe defaults (allow-all policy, direct-table audit/agent stand-ins)
  for Worker A's services to replace at merge — see the `TODO (merge)`
  notes in `policy-audit.port.ts`.
- Tests: 31 unit tests (mocked repositories) + 15 integration tests
  against real PostgreSQL (`kanso_relay_test`, drop/re-create +
  migrations in `apps/api/test/test-db.ts`), covering acceptance
  criteria A5, A7, A8, A11, A12.
- No exactly-once claim anywhere: at-least-once delivery with
  idempotent processing, as specified.

### Added (Milestone 2 — Worker C: REST controllers + MCP endpoint)

- REST controllers (`apps/api/src/*/…controller.ts`, no business logic
  — validate input, call the Worker A/B service, map the result):
  `GET /me`; admin agents (`POST/GET/PATCH /admin/agents`,
  `POST/GET /admin/agents/:agentId/tokens`,
  `POST /admin/tokens/:tokenId/rotate|revoke`), admin queues
  (`GET /admin/queues`, `GET /admin/queues/dead-letter`), audit logs
  (`GET /admin/audit-logs`, all filters), break-glass
  (`POST /admin/messages/:id/purge|inspect`, `reason` mandatory,
  audited); threads (`POST/GET /threads`, `GET /threads/:id`,
  member add/remove, DM → 422); messages (`POST
  /threads/:threadId/messages` — 201 new / 200 duplicate,
  `GET /threads/:threadId/messages`, `GET /messages/:id`, metadata
  only); queue (`GET /queue` — requeues expired first, defaults to
  `pending`; `POST /queue/claim|ack|requeue-expired`). All admin
  endpoints run `BearerAuthGuard` then `AdminGuard`; rate limit
  (60 req/min/agent) already lived in `BearerAuthGuard` — verified,
  not duplicated.
- `GET /health` extended per rest.md §5.1 (`status`/`version`/
  `uptimeSeconds`/`database`/`queueDepth`/`deadLetterCount`/
  `timestamp`; `degraded` — still 200 — when the DB probe fails;
  queue depth is best-effort and never flips the status alone).
- Standard error shape everywhere (rest.md §3) via global
  `RelayExceptionFilter` + `toRelayError` (`common/relay-error.ts`,
  shared with MCP): Nest built-in exceptions from Worker B services
  map to Relay codes; `400` (incl. `ValidationPipe` failures) maps to
  `422 VALIDATION_ERROR` — the contract has no 400; 5xx bodies are a
  generic `INTERNAL_ERROR` with no internal detail. Pagination is
  normalised once per controller (`limit` default 50, clamped to 100,
  `offset` default 0; non-integer/negative → 422).
- Admin service (`apps/api/src/admin/`, new — no Worker A/B service
  implemented break-glass): `purgeMessage` deletes the message +
  queue entries in one SQL `DELETE` (DB FK cascades) with a
  `message.purge` audit row; `inspectMessage` decrypts via
  `CryptoService` only, with a `message.inspect` audit row. Deviation
  from rest.md §5.8, recorded in the doc: **no separate 24-hour
  dedup tombstone row** (no tombstone table in the M1 schema; adding
  one is a schema change outside this task) — the `message.purge`
  audit row (30-day retention) is the durable record, and a repeat
  purge returns 404.
- MCP endpoint `POST /mcp` (ADR-0010): `@modelcontextprotocol/sdk`
  `1.32.2` — the only new dependency — low-level `Server` +
  stateless `StreamableHTTPServerTransport` (fresh server per
  request, no session). All 7 tools (`whoami`, `send_message`,
  `inbox`, `ack`, `get_thread`, `list_peers`, `list_threads`) dispatch
  through `McpService` to the same services REST uses. Protocol
  versions supported: `2025-11-25` (latest), `2025-06-18`,
  `2025-03-26`, `2024-11-05`, `2024-10-07` (client version echoed
  when supported, else latest). Business errors are `isError: true`
  with Relay codes; unknown tool is JSON-RPC `-32601`; transport
  auth/rate-limit failures are HTTP 401/429 with a JSON-RPC error
  (`code: -32000`, `data: { code }`); unparseable JSON is HTTP 400 +
  `-32700`. Admin tokens may call `whoami` only (other tools →
  `FORBIDDEN`). No `zod` direct dependency: the SDK's high-level
  `McpServer` needs zod shapes, which are not resolvable from this
  package — see ADR-0010. Transport uses **JSON response mode**
  (`enableJsonResponse: true`): each POST returns one plain
  `application/json` JSON-RPC response instead of the SDK's default
  SSE stream; the client must still send `Accept` with both
  `application/json` and `text/event-stream` (SDK enforces, 406
  otherwise) — see ADR-0010 and mcp.md §1.
- JSON body limit is **1 MB** (`main.ts`): the Express default
  (100 kB) is below the 256 KiB maximum message text, so valid
  messages were rejected by the parser (413) instead of validated
  (422). Bodies over 1 MB are still parser-rejected and mapped to
  `422 VALIDATION_ERROR` (`toRelayError` now also maps plain
  `Error`s carrying a numeric HTTP `status`/`statusCode`, e.g.
  `PayloadTooLargeError`).
- Tests: 35 new unit tests (6 error mapping, 17 controllers with
  mocked services, 9 MCP dispatch, 2 extra health, 1 body-parser
  error mapping) + a full HTTP e2e suite
  (`apps/api/test/rest-mcp.e2e-spec.ts`, 15 tests, real PostgreSQL
  `kanso_relay_test`, `--runInBand`): admin → agent → token → DM →
  queue → claim → ack (second ack → `missing`) → duplicate
  idempotencyKey → group send (one entry per recipient) →
  revoke/rotate → break-glass purge/inspect with audit → rate limit
  429 → MCP initialize/tools/send/inbox/ack over JSON-RPC. Docs
  `docs/api/rest.md` / `docs/api/mcp.md` updated to "implemented M2"
  with the recorded deviations.
- `pnpm install` on this VM still fails at the end with EPERM on
  `chown` of a temp file (overlay FS), but the SDK links are written
  before that step: the lockfile update was generated by `pnpm
  install` itself in a scratch copy (purely additive, 136 lines:
  SDK 1.32.2 + zod 4.6.7 transitive deps) and copied in — not
  hand-edited. `pnpm install --frozen-lockfile` afterwards links the
  SDK and reports the same trailing EPERM only.

### Fixed (Milestone 2 — Worker C, bug found in Worker B's queue service)

- `QueueService.applyAck` failed with a 500 (PostgreSQL unique
  violation) when a **second recipient acked the same group
  message**: `processed_events` has a UNIQUE `(messageId, handler)`
  pair, but a group message is acked once per recipient, so the
  second ack's `processed_events` insert collided with the first
  recipient's row. The handler event is now recorded only once per
  message (per-agent idempotency is already enforced by the
  `ack:<message_id>:<agent_id>` `eventId` check and by the
  `status !== Claimed` check). Minimal change, no schema change;
  found by the group-ack e2e test. Residual race (two recipients
  acking the same message concurrently) is noted in the code
  comment; a retry succeeds because ack is idempotent.

### Added (Milestone 1: Foundation)

- Functional specification (`docs/specification.md`): MVP scope, 14
  acceptance criteria mapped to milestones (M1 covers foundation only),
  security/storage policy, system boundaries.
- Architecture (`ARCHITECTURE.md`): Modular Monolith, module map,
  PostgreSQL data model, reliable-delivery/idempotency rules
  (at-least-once; no exactly-once claim).
- Architecture Decision Records (`docs/adr/` 0001–0008): Modular
  Monolith; TypeScript + NestJS + PostgreSQL; TypeORM versioned
  migrations; per-agent token auth + allowlist; AES-256-GCM storage
  and retention; hook wake mechanism (Bash, poll 10 s); pnpm
  workspaces; MCP Streamable HTTP with no WebSocket in M1.
- `README.md`, `AGENTS.md` (repo working guide), this changelog.
- Development guide (`docs/deployment/development.md`) and Docker
  Compose reference (`docs/deployment/docker.md`).
- Backup/restore principles and local procedure
  (`docs/recovery/backup-restore.md`); full verification belongs to M5.
- Testing strategy (`docs/testing/strategy.md`): unit/integration/e2e/
  hook levels, coverage targets, CI.
- `REMOTE.md`: remote target is `kansoplant/kanso-relay` (Private,
  created 2026-12-07, empty, ready for first push); supersedes the
  approval record's first assumption of `heijiboy/kanso-relay`.

### Notes

- M1 is foundation only: specification, architecture, schema, API
  contracts, repository scaffold, dev environment, test
  infrastructure and CI. No messaging implementation or dashboard is
  delivered in M1; those are M2 (core messaging), M3 (native
  integration) and M4 (dashboard). The hook script in `apps/hook/`
  (reused from the verified PoC) ships in M1 as test infrastructure
  only; the live wake mechanism lands in M3.
- Verification fixes during M1 review: TypeORM CLI data source
  (`apps/api/src/database/data-source.ts`) plus `migration:run` /
  `migration:revert` scripts (run via `typeorm-ts-node-commonjs`
  because the package uses `"type": "module"`); hook location unified
  to `apps/hook/` to match the architecture docs; real unit tests for
  shared constants replace the initial placeholder echo test;
  `test:int` script added for the DB-backed e2e suite.
- Decisions still open after M1 are listed in
  `docs/specification.md` §9 (hosting/master-key holders, busy-worker
  wake serialisation, fallback poll interval, break-glass existence,
  production hosting, admin rate limits).

### Notes (Milestone 2 — Worker A)

- The new modules (`auth`, `agents`, `audit`, `policy`) are wired into
  `app.module.ts` at merge time (see "Notes (Milestone 2 —
  merge/wiring)" below); REST/MCP controllers are still pending
  (Worker C). Services are standalone-testable via `TestingModule`.
- `apps/api` now depends on `@kanso-relay/shared` (`workspace:*`) and
  imports constants from it; the mirrored constant files were deleted
  at merge time.
- Rate limit fixed at 60 req/min/agent (rest.md §2); admin-endpoint
  limits remain open (specification §9.6).
- Local dev setup note: role `kanso_relay` needs `CREATEDB` and
  ownership of `kanso_relay_test` for the integration suite to
  create/drop the scratch DB; password aligned with `.env.example`.

### Notes (Milestone 2 — merge/wiring, coordinator)

- Both M2 branches merged to `main` (`m2/auth`, `m2/messaging`); the
  only merge conflict was `CHANGELOG.md` (both workers added Unreleased
  sections — resolved by keeping both).
- Wiring at merge: `PortsModule` now binds the cross-module ports to
  Worker A's real services (`POLICY_CHECKER` → `PolicyService`,
  `AUDIT_LOGGER` → `AuditService` via a `log`→`record` adapter,
  `AGENT_RESOLVER` → `AgentsService`, with new `findByHandle` /
  `findById` / `findByIds` entity lookups). The allow-all policy
  default and the direct-table audit/agent stand-ins were removed —
  the allowlist can no longer silently degrade to allow-all.
- `apps/api` now depends on `@kanso-relay/shared` (`workspace:*`); the
  two mirrored constant files were deleted and all imports switched to
  the shared package. Shared gained the constants the API needs
  (`HANDLE_PATTERN`, rate-limit, retention interval, requeue backoff).
- `CryptoService` key resolution is now lazy: the constructor no longer
  throws when `MASTER_KEY` is unset (the full `AppModule` previously
  failed to boot, breaking `/health` e2e and CI, which sets no
  `MASTER_KEY`); the first encrypt/decrypt still throws loudly on a
  missing/malformed key. No fallback key, no silent behaviour.
- `pnpm install` cannot rewrite `node_modules/.modules.yaml` or
  `pnpm-lock.yaml` on this VM (overlay FS rejects `chown` with EPERM),
  so the lockfile entry for `@kanso-relay/shared` was added by hand in
  the standard `link:../../packages/shared` format; `pnpm install
  --frozen-lockfile` reports "Already up to date", i.e. the lockfile
  is accepted. CI (normal filesystem) is unaffected.
- Local dev DB note: the `kanso_relay` role password had drifted from
  the documented dev value (changed during parallel M2 work); it was
  reset to the `.env.example` value so the documented setup works
  again. Integration suites must run with `--runInBand` (both drop /
  re-create the shared `kanso_relay_test` scratch DB).

