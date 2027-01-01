# Local node runtime — Workforce-shaped design v0.5

Status: plan for Codex re-review, carried on PR #132
(`feat/local-node-daemon-session-observe`, base main
`81985115c615b160dd4592ea961e36ab7f9776ed`). Supersedes v0.4
(head `ea37798`) and answers its two remaining findings
(P1 approval connection/state ownership, P2 `Ok(false)`
wording) in §9, point by point; the four v0.3 findings
Codex closed at plan level in v0.4 are unchanged. Urgent/Owner priority is deferred out
of v1 (§6); v1 claims in current server FIFO order. Owner direction unchanged (2027-01-01):
stop assembling the observation seam; the daemon owns the
session from spawn, the AgentWorkforce way; reuse the proven
local path instead of reinventing it; replace the flawed
watcher once the daemon proves itself; no indefinite dual
running; business never waits on daemon work. PR #132's seam
code stays held and unmerged (§8). This document approves no
code, merge, deploy, provisioning, dry-run, real message or
cutover by itself.

## 1. Model in one paragraph

One independent local application per agent machine,
separately enable/disable, low idle cost, bundled by a future
installer (install once, register the agent, pick the project
directory; no Orca requirement). A **supervisor** inside the
daemon owns the Codex child process, its Pool lease and its
registry entry for the session's whole life. A **delivery
sidecar** in the same application claims from KANSO Relay,
journals, submits through the pinned AgentWorkforce
transport and ACKs after a durable result; it observes the
lease, it does not own it. KANSO Relay stays the only
authority for server, queue, identity, claim, journal, ACK,
audit, fence, disposition and UI. Orca is observation only
and holds no wake authority. The watcher is removed at
cutover, after a supervised ownership handoff (§7), not kept
as a parallel wake centre.

## 2. Owned process and thread creation (blocker 1)

"Existing-session/owned-child lifecycle" is not used as a
contract. The exact path at the pin
(`AgentWorkforce/relay` `6c500d5f`, `crates/relay-node`,
Apache-2.0, `default-features=false`) is:

- **Process owner: a thin KANSO OS-child wrapper.** The
  public pin exposes no persistent owned-child handle
  (`proxy_in_account` proxies to an already-running server;
  `run_in_account` is a bounded synchronous command), so the
  supervisor itself spawns the Codex app-server child:
  configured absolute executable, selected `CODEX_HOME`,
  pinned working directory, scrubbed constructed environment,
  retained process handle, and a Windows Job Object
  (kill-on-close, descendants included) / POSIX process
  group as the lifetime owner. Owning the proxy alone is
  never described as owning the server.
- **Thread creation: provider acknowledgement, no first
  turn.** Over the existing pinned framing
  (`frame`/`upgrade_request`/`Decoder`) on the proxy stream
  to the daemon's own child, the supervisor issues one
  whitelisted JSON-RPC `thread/start` with the requested
  model/cwd/policy fields and **no turn**. The accepted
  thread id comes from the provider response, then
  `try_loaded_threads` must contain it. `start_thread` /
  `StartOptions` / `Access` are **not** used: they start a
  turn immediately, and `Access::Full` must not shortcut an
  on-request policy. `start_spawned_thread`, `send_spawned`,
  `send_to_spawned` (may resume an unloaded thread) and
  `run_in_account` join the denylist; the ADR-0047 allowlist
  is updated explicitly in the implementation PR, lifecycle
  symbols only.
- **Connection/lifetime contract.** The supervisor launches
  the owned server itself with explicit arguments: absolute
  executable, app-server mode bound to the selected
  `CODEX_HOME` (both home and its database binding recorded
  in the registry), pinned cwd, scrubbed environment, and
  a private endpoint only the supervisor's control channel
  uses. Before thread creation the supervisor proves the
  answering server is its own child (retained handle +
  creation identity + endpoint ownership); a pre-existing
  home server answering instead settles the launch as
  failed, never adopted. `proxy_in_account` targets a home,
  not a supplied process handle, so the control channel is
  a small owned wrapper over the pinned framing connected
  to that private endpoint; it is justified in the PR as
  the one piece upstream does not expose. The supervisor
  holds **one persistent anchor/control connection** for
  the session's life, because an idle thread may unload
  when its client disconnects and nothing in this design
  reloads it. Loss of the anchor connection, or the thread
  leaving the loaded list, stops claims and settles the
  binding for reconciliation/retirement — no silent resume,
  no spawned-thread helper.
- **One connection owns delivery and approvals (P1).** The
  anchor/control connection is also the delivery
  connection: there is no second, fire-and-forget delivery
  connection. This is forced by the pin's shape, verified
  in source: `send_if_loaded` returns only
  `Result<bool, TurnError>` and drops the connection's
  `ClientState`, so provider approval requests belonging to
  the turn it started would arrive on a connection nobody
  retains — an anchor connection does not receive another
  connection's server requests. Upstream's retained-state
  path (`send_spawned` + `drive`) is likewise not used
  as-is: it runs with `Resume::Saved`, which may resume an
  unloaded thread and would break the no-silent-resume
  gate above, and its pending-request registry is
  process-global, keyed by thread only, with no binding to
  launchId/registration/journal or KANSO decision audit.
  So the supervisor is a **narrow approval broker** on its
  own connection, reusing the pinned framing
  (`frame`/`upgrade_request`/`Decoder`) and the upstream
  `drive` semantics as the reference model (pending
  reference, bounded TTL, refuse-unknown, expiry declines),
  while KANSO owns the state:
  - The supervisor itself issues `turn/start` for the
    claimed message on the anchor connection, only after
    the loaded check passes on that same connection, and
    retains the request correlation and every
    server-initiated request until `turn/completed` (or a
    terminal turn error) for that turn is observed on the
    same connection. Submission, approval servicing and
    completion are one retained state machine, never three
    connections.
  - Server-initiated requests are whitelist-only:
    `item/commandExecution/requestApproval`,
    `item/fileChange/requestApproval`,
    `item/permissions/requestApproval` (and their legacy
    aliases) plus `item/tool/requestUserInput`. A request
    for another thread, or an unknown method, is refused
    immediately on the connection (JSON-RPC error /
    decline) and surfaced in status; it is never held,
    never approved, and never answered from a later
    decision.
  - Each held request gets a single-use reference bound to
    launchId + threadId + turnId + provider request id +
    method + params digest, journaled before it is
    surfaced. Only an authenticated human decision naming
    that exact reference (Relay decision surface; status
    shows a redacted summary, never raw params) is written
    back, on the same connection, as the response to that
    request id. A decision for an unknown, expired,
    already-answered or mismatched reference writes
    nothing. The supervisor never auto-approves and never
    weakens policy.
  - Held requests expire after a bounded wait (15 minutes,
    matching the upstream `drive` TTL): on expiry the
    broker answers decline on the still-live connection and
    journals the expiry; the turn then settles however the
    provider settles it. Connection loss drops every
    pending reference unanswered, settles the attempt
    `in_doubt` for reconciliation, and no decision arriving
    afterwards can approve anything — a replacement session
    never replays the turn or inherits the reference.
- **Delivery semantics.** Delivery is the broker's
  `turn/start` above with the message visible
  (`Hide::Never` equivalent: no hidden/compact injection),
  plus `RolloutSummary::load/turn_for` for receipt
  corroboration. Where any retained `send_if_loaded` probe
  remains (qualification only, never claimable delivery),
  its `Ok(false)` — returned before any turn frame is
  forwarded — is **proven-not-submitted** evidence, not
  `in_doubt` and not `in_doubt`-adjacent; only a forwarded
  frame without a confirmed turn is `in_doubt`. Relaycast
  remains an Apache-2.0 client SDK in the build graph only:
  no server, no second
  queue, never instantiated. Upstream queue/fleet/identity
  are never imported.
- **Idle-creation proof is a qualification item, not an
  assumption.** The Windows dossier (§6) must demonstrate
  `thread/start` creating an idle loaded thread with no
  turn at the pin, **and** that thread surviving the
  intended idle period and anchor-connection boundaries
  (disconnect/reconnect of the delivery connection, idle
  wait) still loaded, with zero turns before explicit
  delivery. If it cannot, work stops and a bounded
  bootstrap turn needs its own explicit Owner approval;
  empty text is still a turn and is never used as a
  workaround. Provision/shadow never run a first turn by
  accident.

## 3. Identity: local sequence vs server generations (blocker 2)

- The daemon mints only a **local** `launchId` (UUID) and a
  durable monotonic `localSessionSequence` per agent. These
  order local launches; they are never presented as Relay
  generations.
- **Relay mints the authoritative generations.**
  `createRegistration` already returns `sessionGeneration`
  and `registrationGeneration`; the registry stores those
  returned values verbatim against the provider-confirmed
  thread. No server-authority redesign, no new ADR/API for
  counters.
- `providerSessionRef` is defined, not an alias: the
  provider-confirmed thread reference returned by
  `thread/start`, stored as its hash
  (`providerThreadRefHash`, matching the existing contract)
  plus the thread id in the local registry only. It is not
  a pid, slot or lease id.
- Home identity = hash of the canonical `CODEX_HOME` path
  bound to the Pool profile id that selected it; the mapping
  profile → home → launchId → thread → registration receipt
  is one registry record.
- Registration idempotency is a **scoped server delta**, not
  a local claim: current `createRegistration` reads no
  launchId and inserts a fresh row per request, so replaying
  after a lost response would mint a second registration.
  The implementation PR therefore includes, as one audited
  API/persistence delta with its own ADR: durable launchId
  uniqueness scoped tenant+node+recipient, identical-request
  replay returning the original receipt (same registration
  and generations), changed-payload replay rejected as
  conflict, and transactional concurrency semantics (two
  concurrent identical requests settle to one row, one
  receipt). Migration is expand-only and reversible.
  Crash-after-commit-before-response and concurrent-replay
  tests are acceptance items (§8). Until that delta lands,
  no retry of an ambiguous registration POST is permitted.
  Pool corroborates the mapping and lease; Pool never
  invents or echoes a server generation.
- Bootstrap order, no circularity: local launch facts →
  thread acknowledgement → registration → returned server
  generations stored → Pool binding corroboration →
  claimable.

## 4. Owned lifecycle and registry (blocker 3)

Requested settings are recorded as **requested**; only
provider-accepted identity is recorded as **accepted**. The
registry is a launch record, not proof of success. States,
each transition durable before the next step:

`spawn_intent` (launchId, requested account/home/cwd/model/
policy, config digest) → `lease_acquired` → `child_created`
(pid + process creation identity + Job Object handle held)
→ `thread_acknowledged` (provider thread id, loaded-list
contains it) → `registered` (server generations + receipt
stored) → `active` (claimable) → `retiring` → `closed`.

- A rejected model/flag, early child death, a pre-existing
  shared server answering instead of the owned child, a
  reused pid, or a malformed thread response never becomes
  `active`; the launch settles as failed, the lease is
  settled (§5), and nothing claims.
- Liveness is the retained process handle plus creation
  identity, not pid existence and not foreign-session
  inspection. Where exact effective settings are not exposed
  by the provider, the registry records the supported launch
  contract and the one-time acknowledgement, labelled as
  such; effective facts are never claimed as observed. No
  repeated model/policy observation gate runs on the
  unchanged owned child, and configured values are never
  labelled `envProvenance=verified` to pass PR #131
  validators: the owned-launch proof is a new versioned
  adapter-proof type (`owned_launch_ack`) with its own
  validator, and registry/config/adapter-proof schemas are
  versioned together.
- Crash-safe spawn (Windows, the v1 target): create the
  child **suspended**, assign it to the owned Job Object
  before it executes, persist the creation receipt
  (pid + creation identity + launchId) durably, only then
  resume. There is no window where a running child exists
  without a durable receipt. A kill-on-close Job Object
  means supervisor death kills the child tree; a
  replacement therefore never assumes adoption — restart
  reconciles proven child/descendant exit from the receipt
  before releasing the lease or spawning a successor. No
  separate lifetime holder in v1; POSIX is out of initial
  scope and gets its own contract before any POSIX claim.
  An ambiguous `thread/start` response (sent, response
  lost) is resolved by observing the loaded list on the
  owned server and matching the launch record; a second
  `thread/start` is never issued for one launch — if the
  thread cannot be proven, the launch settles failed and
  the child retires.
- Registry and config publish under a single-supervisor
  instance lock through a **manifest commit pointer**: each
  revision writes its files (temp, fsync, rename), then a
  single manifest naming the revision and file digests is
  atomically renamed last. Readers accept only a manifest
  whose digests all match; a crash mid-publish leaves the
  previous manifest authoritative and mixed revisions are
  never claimable. The local counter is durable and never
  reset or deleted to mint continuity. No blind second
  spawn after ambiguous startup, no duplicate registration.
  Orphan cleanup touches only children the registry proves
  we spawned.

## 5. Lease ownership through session life (blocker 4)

- The **supervisor** owns the Pool lease end to end:
  acquire before spawn, activate at `active`, **renew
  throughout the session** per the existing R6 contract
  (renew at `renewAfterSeconds`, before expiry), release
  only after quiescence. The delivery sidecar remains
  observe-only. "Never outside spawn/close" from v0.2 is
  withdrawn; renewal during life is the contract.
- Lease token stays in supervisor memory / DPAPI reference,
  never in message content, registry plaintext or logs.
- Failed renewal, revocation, or quota zero/unknown observed
  before a claim: stop claiming new work immediately, fence
  the binding, settle in-flight state honestly
  (`in_doubt` stays `in_doubt`), then retire. No claim is
  made on a lease known dead.
- Retirement order: stop claims → drain or fence in-flight
  → close thread → terminate child and descendants (Job
  Object) → verify exit → only then release the lease and
  allow a successor. Never two children on one exclusive
  lease; lease ownership is held through bounded retirement
  while needed.
- Replacement is explicit: Pool selects the successor
  account, daemon spawns a new session, new launchId, new
  registration, announced takeover naming the checkpoint
  resumed from. No credential or registration inheritance
  across accounts, no silent rebind, and closing a
  quota-exhausted session never authorizes resending a
  possibly-submitted message on its successor. Pool-owned
  login inside the selected account's own home is distinct
  from inheriting a predecessor's Relay binding/token.
- Watcher removal is a supervised handoff: the daemon
  supervisor becomes lease/session/epoch owner and issues a
  stopping receipt for the old owner before the watcher path
  is deleted (§7). A stale wake pointing at a dead session
  is ignored; the daemon claims its Relay queue directly.

## 6. Concurrency, honestly scoped (blocker 5)

- **Initial scope: one serial owned session per agent
  binding.** Serial key = registration/binding. Per-binding
  in-flight = 1, matching the existing composition,
  per-thread submit serialization and G3 zero-outstanding
  rule. An `in_doubt` attempt blocks its binding; urgency
  does not preempt a busy thread and never bypasses
  uncertainty.
- **Priority/aging is deferred out of v1.** Current
  `QueueClaim` selects pending entries `ORDER BY created_at
  ASC` with no priority selector; a local scheduler cannot
  pick a later urgent entry without claiming others first.
  v1 therefore uses current server FIFO exactly as-is and
  promises no urgent lane. Authenticated priority, if ever
  wanted, is a separately reviewed server delta
  (server-stamped priority + claim API/schema change), not
  a local trick. Frozen v1 limits: one serial binding,
  global in-flight = 1, no speculative local claimed
  backlog (claim only when ready to submit), queue-lease
  renew timer on the single claimed message.
- Independent bindings (other agents, or a future second
  binding) run as independent registry/journal/lease units;
  one held binding does not block another. The registry
  schema is multi-binding-ready, but the **multi-binding
  no-head-of-line proof is explicitly deferred** and not
  claimed passed in v1. Any server-contract change lanes
  would need is named in the implementation PR, not hidden
  behind "new loop only".
- Synchronous helper calls run off the supervisor event loop
  (worker process/thread) so lease renewal and timers are
  never blocked by a submit. One writer per journal;
  idempotency and uncertainty rules unchanged. Restart
  order: reconcile registry → settle leases → resume claims,
  never claims first.
- Transport QoS and process lifecycle live here; job
  assignment and business-checkpoint continuation belong to
  the agent/Coordinator, not a task manager in Relay.
  Delivery/receipt/ACK is not job completion or reply.

## 7. Setup boundary, preflight, cutover (blockers 6–7)

Commands stay few, through the PR #131 builder and versioned
config schema. Existing run/shadow loops, composition,
permit authority, LeaseKeeper, journal/recovery/health are
reused; new work is the owned lifecycle/registry/provision/
status integration and the deltas above — not another
delivery engine.

- **`provision` writes machine setup only, spawns nothing,
  and produces no runtime config.** It creates the protected
  state root and directories, helper build + digest pin,
  credential references/DPAPI under the intended OS
  identity, and a clearly non-runtime **setup manifest**.
  It cannot create the journal/anchor or final config:
  journal genesis binds the real registrationId, which does
  not exist before registration. It is idempotent and
  resumable from a partial-failure manifest; re-running
  completes missing steps, never creates a second session
  or second journal. Setup authority is a bounded admin
  scope with server-side TTL and revocation that holds even
  if the process is killed. Registry/config/state placement
  is ACL-protected; registry administrative metadata never
  enters message content.
- **Binding finalization** runs inside first `run`, after
  the acknowledged thread and the reconciled registration
  receipt (§§2–4), in this order: once-only journal/anchor
  initialization in a fresh journal namespace for that
  registration, registration cache + final config commit
  (manifest pointer, §4), preflight, then claimable. Each
  genuinely new registration gets its own journal namespace;
  prior continuity evidence is preserved read-only, never
  reset or relabelled. Restart of `run` reconciles the
  existing registry before any spawn; re-provision while a
  binding is `active` or ambiguous is refused, not merged.
- **Registration authority after setup.** First run and
  every later account replacement need bounded registration
  authority at that moment; a node token cannot call the
  AdminGuard registration POST, and no indefinite cached
  admin credential or automatic privilege extension is
  permitted. Each replacement therefore runs under a fresh
  bounded admin grant issued for that replacement (Owner-
  approved scope, server TTL, revoked in `finally`), or it
  stops and reports. This is named in the cutover approval
  so replacement never discovers it mid-incident.
- **`preflight` has two distinct outcomes.** Read-only
  dry-run: capability-limited, ordered blockers, exit 0/2/3;
  with the outstanding-check write withheld it correctly
  ends at `outstanding_check_write_not_approved` — that is
  the expected read-only result, not a failure and not
  PASS. Full pre-fence PASS (exit 0) requires the explicitly
  approved outstanding/anchor write. No wording turns the
  no-write packet into PASS. The 25-second cap is a
  per-delivery admission/spawn grant only — not the life of
  the owned process and not the Pool lease; the three time
  domains stay distinct.
- **`status`** is read-only, scoped, redacted delivery state
  (queued/claimed/submitted/receipt/ACKed/in-doubt) from
  journal + scoped server views. It never uses a
  write/recovery composition or `GET /queue` (which requeues
  expired leases), shows no cross-agent statistics and holds
  no admin decrypt authority.
- **Cutover and rollback are conditional, not promised.**
  The one-real-message test runs in a bounded, approved
  recipient test window: the exact-message fence pauses
  that recipient only; all other traffic is unaffected, and
  that pause is stated up front. Handback (route CAS to
  legacy + fence release) is allowed only when reconciliation
  proves it safe: outstanding = 0, receipt settled, epoch
  matches, no `in_doubt`. Ambiguity retains the fence and
  `admission_required` and escalates to the Owner; a manual
  rollback request never overrides an unsettled message, and
  no availability promise authorizes duplicate delivery.
  The failure path (simulated `in_doubt` → handback refused)
  is rehearsed alongside success. The old wake path is
  retired only after the new lease/session owner and delivery
  path are proven, with explicit responsibility/credential
  handoff and stopping receipt; business stays on legacy
  until that approved transition. Shadow is bounded
  observation beside legacy, then one real message, then
  cutover — no indefinite dual running.

## 8. Proof sequence and acceptance

Each step separately approved; business runs on the current
route throughout.

1. **Plan re-review** (this v0.5): one Codex verdict, all
   blockers in one round.
2. **Implementation**: one branch/PR from a clean approved
   base (not carrying PR #132's held seam code), Hanah team
   codes, Codex reviews the whole diff. ES-22 splits:
   supervisor/lease lifecycle, provider startup/delivery,
   registry/provision/secret handling, scheduler,
   status/CLI. ES-21 ceilings with named responsibility
   splits. Simulated tests first; every default production
   path gets a regression test, not only injected seams.
3. **Windows setup dossier**: one staged package — helper
   build/digest/describe, idle `thread/start` qualification,
   provision, spawn/registry/registration, config, preflight
   (read-only outcome first; write-approved PASS only under
   its own approval).
4. **Shadow**: bounded observe-only beside legacy; proves
   stability only.
5. **One real message**: locked packet, fence, route CAS,
   one claim/submit/ACK/reply, handback and refused-handback
   both rehearsed.
6. **Cutover**: daemon becomes the route; watcher/hook wake
   path removed under the §7 handoff.

Acceptance minimum, building on existing journal/ACK/
receipt-mismatch/crash tests: failed or early-exit startup →
no claim, owned lease settled; provider rejects settings or
returns no thread → never `active`; crash before/after
registry commit → no duplicate child, registration or
counter reset; pid reuse or descendant still alive → no
takeover; active lease-renew loss or zero quota → stop new
claims; uncertain delivery → no replay on replacement;
conditional handback only after reconciliation;
registration replay: lost response and concurrent identical
requests settle to one registration/receipt, changed
payload conflicts; idle thread survives the intended idle
and delivery-connection boundaries still loaded, zero turns
before delivery; approval broker: a request on the
delivery connection is surfaced, held and answered only by
an authenticated decision naming its exact reference,
unknown-method/other-thread requests are refused at once,
expiry declines on the live connection, a stale/expired/
mismatched decision writes nothing, and connection loss
drops pending references with the attempt settled
`in_doubt` and never replayed; `Ok(false)` before any
forwarded frame is recorded proven-not-submitted, never
`in_doubt`. Independent-binding responsiveness
while a held binding stays fenced is a **deferred**
multi-binding acceptance item, consistent with §6, and is
not part of the v1 minimum. Windows helper build/digest/describe and
actual lifetime/durability qualification stay required — a
startup registry does not prove disk/namespace correctness
or same-turn receipt agreement. Muse needs an explicit
wake/receipt capability mapping before Muse cutover,
without blocking the Codex-only first proof; the Muse
adapter integrates KANSO's existing wake mechanism, hook as
fallback only until cutover proves itself. Installer/
autostart/updater are later packaging; a manual foreground
runtime suffices for the first proof.

## 9. Disposition of v0.3/v0.4 findings and held seam

1. Registration replay: §3 — scoped audited server delta
   (durable launchId uniqueness tenant+node+recipient,
   identical replay returns original receipt, changed
   payload conflicts, transactional concurrency, migration/
   ADR, crash/concurrent-replay tests); no ambiguous-POST
   retry before it lands; generations stay server-minted.
2. Setup order: §7 — `provision` is machine setup only
   (directories, helper, secret references, non-runtime
   setup manifest); binding finalization after thread +
   registration receipt does once-only journal/anchor in a
   fresh per-registration namespace, cache/config commit,
   preflight, then claimable. Replacement registration
   authority is a fresh bounded admin grant per replacement,
   never cached indefinitely.
3. Connection/lifetime: §2 — supervisor launches the owned
   server with explicit args and private endpoint, proves
   the answering server is its child, holds one persistent
   anchor/control connection (idle unload stops claims, no
   silent resume), delivery only while loaded; idle
   creation **and** survival across idle/connection
   boundaries are qualification items. Approval ownership
   is item 6 below, superseding v0.4's wording here.
4. Crash recovery: §4 — create suspended, assign Job
   Object before execution, persist creation receipt, then
   resume; supervisor death reconciles proven exit, no
   adoption assumption; ambiguous `thread/start` resolved
   by loaded-list observation, never a second start;
   registry+config publish via manifest commit pointer so
   mixed revisions are never claimable. POSIX out of v1.
5. Priority: §6 — deferred out of v1; current server FIFO
   as-is, frozen limits (serial binding, global in-flight
   1, no speculative claimed backlog); multi-binding
   acceptance labelled deferred in §8.
6. v0.4 P1, approval connection/state ownership: §2 — one
   supervisor-owned connection is anchor, delivery and
   approval channel; `send_if_loaded` is not claimable
   delivery because it drops `ClientState`, and upstream
   `send_spawned`/`drive` is not used as-is because
   `Resume::Saved` may resume an unloaded thread and its
   pending registry is thread-keyed process-global state
   with no launchId/registration/journal binding. The
   narrow KANSO broker retains request correlation and
   server-initiated requests on the exact connection that
   issued `turn/start` through turn completion, whitelists
   approval methods, refuses unknown/other-thread requests
   at once, binds each held request to a single-use
   journaled reference (launchId + threadId + turnId +
   request id + method + params digest), writes back only
   an authenticated human decision naming that reference,
   declines on bounded expiry, and drops all pending
   references unanswered on connection loss with the
   attempt `in_doubt` and never replayed.
7. v0.4 P2, `Ok(false)` wording: §2 — `Ok(false)` returned
   before any turn frame is forwarded is
   proven-not-submitted, never `in_doubt` or
   `in_doubt`-adjacent; only a forwarded frame without a
   confirmed turn is `in_doubt`.

Held seam (PR #132 head `fe2501b`): missing `spawnSync`
import, MCP order-vs-set comparison, unknown hook-trust
coerced to `untrusted`. Superseding the seam is not fixing
it; it stays held/unmerged, and any future reuse must fix
all three with regression tests first. Plan approval would
not make PR #132's held implementation mergeable.

## 10. Questions for Codex (one verdict)

1. Is the §2 launch path exact and sufficient at the pin —
   including the approval broker replacing `send_if_loaded`
   for claimable delivery — any symbol that should move
   between reuse, wrapper and denylist?
2. Do §§3–4 close the generation and lifecycle gaps without
   a server-authority redesign?
3. Is the §5 lease contract complete against R6, including
   retirement and watcher handoff?
4. Are §§6–7 honest scope: serial v1, FIFO with priority
   deferred, deferred multi-binding proof, conditional
   handback?
5. Verdict: APPROVED or CHANGES REQUESTED, findings ordered,
   ES-21/ES-22 noted. No code/merge/deploy/live authority is
   requested in this round.
