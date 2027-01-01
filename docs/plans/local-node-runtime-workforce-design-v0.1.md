# Local node runtime — Workforce-shaped design v0.3

Status: plan for Codex re-review, carried on PR #132
(`feat/local-node-daemon-session-observe`, base main
`81985115c615b160dd4592ea961e36ab7f9776ed`). Supersedes v0.2
(head `665e37e`) and answers its seven ordered blockers in
§9, point by point. Owner direction unchanged (2027-01-01):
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
- **Delivery: `send_if_loaded` with `Hide::Never`**, as
  already proven, plus `RolloutSummary::load/turn_for` for
  receipt corroboration. Relaycast remains an Apache-2.0
  client SDK in the build graph only: no server, no second
  queue, never instantiated. Upstream queue/fleet/identity
  are never imported.
- **Idle-creation proof is a qualification item, not an
  assumption.** The Windows dossier (§6) must demonstrate
  `thread/start` creating an idle loaded thread with no
  turn at the pin. If it cannot, work stops and a bounded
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
- Registration is **idempotent by launchId**: a retry after
  an ambiguous response replays the same launchId and stores
  the returned receipt; it never mints a second registration
  for one launch. Pool corroborates the mapping and lease;
  Pool never invents or echoes a server generation.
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
- Registry and config publish atomically (write-temp, fsync,
  rename) under a single-supervisor instance lock; the local
  counter is durable and never reset or deleted to mint
  continuity. Crash between spawn and registry commit:
  restart reconciles from the durable `spawn_intent` and
  process creation identity — adopt the still-owned child
  if identity matches, otherwise settle it as orphaned
  (terminate via Job Object if still ours) and record the
  outcome. No blind second spawn after ambiguous startup, no
  duplicate registration, no counter reset. Orphan cleanup
  touches only children the registry proves we spawned.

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
- Urgent/Owner priority is **claim-ordering only**: among
  pending messages for the binding, authenticated priority
  (server-stamped sender kind/Owner flag, never client
  assertion) claims first, with aging so normal traffic
  cannot starve. Bounds are config-frozen: global in-flight
  cap across bindings on the machine, per-binding queue
  bound with backpressure (stop claiming, surface in
  `status`), queue-lease renew timers per claimed message.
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

- **`provision` writes setup, spawns nothing.** It creates
  the protected state root, fresh journal/anchor once,
  helper build + digest pin, credential references/DPAPI
  under the intended OS identity, and the generated config
  (no placeholders) with `provisionNewJournal=false` once
  the journal exists. It is idempotent and resumable from a
  partial-failure manifest: re-running completes missing
  steps, never creates a second session or second journal.
  Setup authority is a bounded admin scope with server-side
  TTL and revocation that holds even if the process is
  killed. Registry/config/state placement is ACL-protected;
  registry administrative metadata never enters message
  content.
- **First `run` spawns and registers** (§§2–4). Restart of
  `run` reconciles the existing registry before any spawn;
  re-provision while a binding is `active` or ambiguous is
  refused, not merged.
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

1. **Plan re-review** (this v0.3): one Codex verdict, all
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
independent binding stays responsive while a held binding
remains fenced; conditional handback only after
reconciliation. Windows helper build/digest/describe and
actual lifetime/durability qualification stay required — a
startup registry does not prove disk/namespace correctness
or same-turn receipt agreement. Muse needs an explicit
wake/receipt capability mapping before Muse cutover,
without blocking the Codex-only first proof; the Muse
adapter integrates KANSO's existing wake mechanism, hook as
fallback only until cutover proves itself. Installer/
autostart/updater are later packaging; a manual foreground
runtime suffices for the first proof.

## 9. Disposition of v0.2 blockers and held seam

1. Owned-process/thread path: §2 — KANSO OS-child wrapper +
   Job Object, idle `thread/start` acknowledgement,
   `send_if_loaded`; `start_thread`/`Access::Full`/spawned-
   thread machinery denylisted; idle-creation qualification
   or separately approved bootstrap turn.
2. Generations: §3 — local `launchId`/`localSessionSequence`
   only; Relay-minted generations stored from the
   registration receipt; `providerSessionRef` defined;
   idempotent registration by launchId.
3. Lifecycle/registry: §4 — requested vs accepted, durable
   state machine, handle+creation identity, versioned
   `owned_launch_ack` proof, atomic publish, single-
   supervisor lock, crash/orphan reconciliation.
4. Lease: §5 — supervisor acquires/activates/renews through
   life/releases after quiescence; sidecar observe-only;
   renewal-loss fencing; watcher handoff with stopping
   receipt.
5. Concurrency: §6 — one serial binding in v1, priority as
   claim-ordering with aging, frozen bounds, multi-binding
   no-HOL proof deferred and not claimed.
6. Setup/preflight: §7 — provision writes setup and spawns
   nothing, first `run` spawns/registers, idempotent resume,
   bounded admin TTL/revocation, read-only dry-run vs
   write-approved PASS distinguished, 25s grant scoped to
   per-delivery admission.
7. Cutover/rollback: §7 — bounded recipient test window,
   conditional handback after reconciliation, ambiguity
   retains fence and escalates, failure path rehearsed, old
   path retired only after proven handoff.

Held seam (PR #132 head `fe2501b`): missing `spawnSync`
import, MCP order-vs-set comparison, unknown hook-trust
coerced to `untrusted`. Superseding the seam is not fixing
it; it stays held/unmerged, and any future reuse must fix
all three with regression tests first. Plan approval would
not make PR #132's held implementation mergeable.

## 10. Questions for Codex (one verdict)

1. Is the §2 launch path exact and sufficient at the pin —
   any symbol that should move between reuse, wrapper and
   denylist?
2. Do §§3–4 close the generation and lifecycle gaps without
   a server-authority redesign?
3. Is the §5 lease contract complete against R6, including
   retirement and watcher handoff?
4. Are §§6–7 honest scope: serial v1, deferred multi-binding
   proof, conditional handback?
5. Verdict: APPROVED or CHANGES REQUESTED, findings ordered,
   ES-21/ES-22 noted. No code/merge/deploy/live authority is
   requested in this round.
