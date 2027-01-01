# Local node runtime — Workforce-shaped design v0.1

Status: plan for Codex review, carried on PR #132
(`feat/local-node-daemon-session-observe`, base main
`81985115c615b160dd4592ea961e36ab7f9776ed`). Owner approved
2027-01-01: build the session observation seam and prepare the
daemon; direction reaffirmed 2026-12-30–2027-01-01: keep it
simple, reuse the proven AgentWorkforce local path instead of
reinventing it, replace the flawed local watcher once the daemon
runs and proves itself, do not run old and new in parallel
indefinitely, and never let daemon work block business on the
current route. This document is the design for the missing local
runtime. It approves no code beyond PR #132, no merge, deploy,
provisioning, dry-run, real message or cutover by itself.

## 1. What exists, what is missing

Exists on main `8198511` (PR #131, trial-deployed healthy):
production launcher builder, versioned config schema,
capability-limited `preflight`, mailbox fence, disposition /
outstanding / defer / confirm contract, native helper directly
linking pinned `agent-relay-node` (ADR-0047), spawn-grant cap,
observed `describe` qualification. PR #132 adds the session
observation seam: live model/policy over the existing-session
proxy through a strict JSON-RPC whitelist, loaded-list gate,
observation-only `thread/resume`, no turn, fail-closed.

Missing, and why preflight stopped on Windows: there is no
approved current config, no successor registration/binding for
the current Coordinator session (Step B tk11 is retired, no
inheritance, no silent rebind), no generated local runtime
state (journal/anchor), no qualified Windows helper artifact,
no real Pool `/pool/observe` evidence, and no persistent local
runtime process that owns the loop the way AgentWorkforce's
local node does. Each missing piece surfaced as its own blocked
round. This design collapses them into one runnable path with
one approval list, proven by dry-run before any exact run.

## 2. Boundary: reuse, adapt, KANSO-only

AgentWorkforce shape being followed: a central server, a local
node process on the agent machine that delivers into the real
session, and a human web surface. KANSO already has the server
and web surface; only the local node shape is adopted.

| Piece | Choice | Source / licence | Why |
| --- | --- | --- | --- |
| Existing-session delivery + observation | **Direct reuse** (already linked) | `AgentWorkforce/relay` `6c500d5f3b5f1407c476ad84a647087d1840c73a`, `crates/relay-node`, Apache-2.0, `default-features=false`; Relaycast client SDK `a7433eb2` Apache-2.0 build dependency only, never instantiated | Proven local delivery path. Denylisted upstream serve/core/fleet/spawn/queue/router capabilities are never named or instantiated. |
| Local runtime shape: one installed process, one generated config, register once, status/doctor surface | **Adapt the shape**, KANSO code | — | Upstream daemon owns its own queue/identity; KANSO config must pin registration, binding and helper digest and fail closed. Only the shape is followed. |
| Server, queue, identity, audit, admission, claim, journal, ACK, fence, disposition | **KANSO-only authority** | — | AgentWorkforce never becomes a second authority; no Relaycast server, second queue or client. |
| Pool lease/quota/account selection | **KANSO-only, observe-only** | — | Pool alone selects and reserves accounts; runtime observes, never acquires/renews/releases/rotates by itself. |
| Windows durability (LockFileEx, ACL, anchor) | **KANSO-only helper primitives** | — | No allowlisted upstream seam covers Win32 durability for the KANSO journal. |
| Muse wake | **KANSO existing mechanism**, provider adapter | — | Not replaced by AgentWorkforce; integrated behind the same runtime interface, hook stays fallback until cutover proves itself. |

Any further self-built piece proposed during implementation
must name why the proven upstream part cannot be used, in the
PR, before it is written.

## 3. Runtime design

One independent local application per agent machine, separately
enable/disable, low idle cost, no Orca requirement (Orca is an
optional observation host, never the message path). A future
installer bundles runtime + helper; a new machine installs
once, registers the agent, picks the project directory.

Commands, deliberately few, all through the single builder and
the versioned config schema from PR #131:

- `provision --config-out <file>` — the only writing setup
  step, separately approved: successor registration for the
  current binding (bounded temporary admin, revoked in
  `finally`), credential references only (DPAPI on Windows,
  never secret values in config/Relay/chat/logs), fresh state
  root with journal/anchor created once through the durability
  binding, helper built on the target and digest-pinned, and a
  generated config with **no placeholders** filled from observed
  facts only. If the state root already holds another run's
  journal/anchor, stop and report; never delete or reuse to
  mint continuity. Any value not observable is a named blocker,
  never invented from fixtures.
- `preflight --config <file>` — existing capability-limited
  dry-run: observe only, ordered blocker list, hash-only
  evidence, exit 0/2/3. Outstanding-check server write only
  under its explicit approval flag.
- `run --config <file>` — the persistent runtime loop below.
- `status --config <file>` — read-only: binding, route, queue
  counts, journal anchor, last delivery state, blockers.
  Redacted by construction; no secret, no message content.

Runtime loop, single writer for journal/ACK:

1. Observe Pool lease/quota and session facts (PR #132 seam for
   live model/policy; process/env/rollout observation as in
   PR #131). Binding mismatch, stale lease, zero quota,
   `envProvenance=unknown` or failed observation hold before
   claim — fail closed, no waiver.
2. Claim from KANSO Relay only, journal durably, then submit
   through the provider adapter (Codex: helper `send_if_loaded`,
   `Hide::Never`, narrow 25s spawn grant, final write gate;
   Muse: existing wake mechanism). ACK only after the result
   is durable, never on claim alone.
3. Receipt is KANSO-authoritative (trailer/hash chain) with
   upstream turn-id agreement. Ambiguous submit/receipt/ACK
   stops that lane in `in_doubt`; never blind-resend.
4. Bounded parallelism: one long message must not block later
   ones. Lanes are bounded, with an urgent/Owner lane and
   aging so normal work is not starved. One job stays bound to
   one account/session; if quota dies mid-job, preserve
   checkpoint/uncertain state and continue from checkpoint on
   the Pool-selected successor — never resend blindly.
5. Session replacement is explicit: successor binding needs
   its own approval, the new session announces takeover with
   the checkpoint it resumed from, and a stale wake pointing at
   a dead session is ignored in favour of claiming the queue
   directly. No credential or registration inheritance.

Delivery-state evidence is a first-class output: for any
message, `status` answers where it is (queued, claimed,
submitted, receipt observed, ACKed, in doubt) from journal +
server state, without message content.

## 4. Proof sequence and approvals

Each step is separately approved; the list is stated once here
so no step invents a new gate later. Gates that block no real
error are not added.

1. **Plan review** (this document + PR #132 diff): Codex
   verdict in one round — gaps, faults, optimisations, and
   every missing runtime piece named at once.
2. **Runtime implementation**: one branch/PR, Hanah team codes,
   Codex reviews the whole diff base→head. Reuse builder,
   preflight, helper and journal; new code is the loop, lanes,
   `provision`/`status` and provider adapter wiring only.
   ES-21/ES-22, simulated-data tests first, one handover.
3. **Windows provision + preflight**: successor binding,
   credential references, journal/anchor, helper build and
   qualification matrix, generated config, then preflight
   PASS or ordered blockers. Outstanding-check write named in
   that approval if wanted.
4. **Shadow**: observe-only beside the legacy route, bounded
   time, no claim/ACK/submit. Proves observation stability
   only — not delivery.
5. **One real message**: locked packet, fence, route CAS,
   exactly one claim/submit/ACK/reply, handback to legacy.
   Ambiguity keeps fence + `admission_required`.
6. **Cutover**: only after the real message proves itself.
   Daemon becomes the route, watcher/hook path is removed,
   not kept in indefinite parallel. Rollback is route CAS back
   to legacy plus fence release, rehearsed in step 5.

Merge and deploy stay separate approvals at every stage.
Business continues on the current route throughout; no step
waits on daemon perfection.

## 5. Known blockers this design must close or name

- `providerSessionRef` and authoritative `sessionGeneration`
  source for the current binding: PR #132 closes live
  model/policy; it does not by itself mint these two facts.
  `provision` must observe them from an authoritative source
  (Pool wire carries `sessionGeneration`; never echo the
  request) or stop with the exact blocker.
- Real Pool `/pool/observe`: wire contract exists and fails
  closed; a real Pool implementation/evidence is still owed.
- Windows helper qualification: build, `cargo tree`, licence
  inventory, exact digest, observation-seam matrix on target.
- Receipt-mismatch evidence and real-session matrix remain
  qualification items, not plan assumptions.

## 6. Questions for Codex (one verdict)

1. Is the reuse boundary in §2 exact — any upstream symbol or
   shape proposed here that should be direct reuse instead of
   KANSO code, or any KANSO code that duplicates a proven part?
2. Does `provision` as the single writing setup step close the
   config/registration/state/helper gaps in one approved
   action, or is a piece still missing before preflight can
   PASS on the current session?
3. Are lane bounds, urgent lane and aging sufficient for the
   no-head-of-line-blocking requirement without weakening the
   single-writer journal or in-doubt semantics?
4. Is the proof sequence lean — any step that blocks no real
   error and should collapse, any real error no step catches?
5. Verdict on PR #132 itself (whole diff base `8198511` →
   head) together with this plan: APPROVED or CHANGES
   REQUESTED, findings ordered, ES-21/ES-22 and test evidence
   checked, not taken from the PR body.
