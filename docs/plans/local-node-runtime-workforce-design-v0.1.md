# Local node runtime — Workforce-shaped design v0.2

Status: plan for Codex re-review, carried on PR #132
(`feat/local-node-daemon-session-observe`, base main
`81985115c615b160dd4592ea961e36ab7f9776ed`). Supersedes v0.1
and the session-observation seam direction. Owner decision
2027-01-01: stop assembling the observation seam; redesign the
local runtime the AgentWorkforce way — the daemon owns the
session from spawn instead of attaching to a session someone
else started and then proving facts about it. PR #132's seam
code is held, not merged; its review findings are recorded in
§7 so nothing is lost if any part is ever reused. This document
approves no code, merge, deploy, provisioning, dry-run, real
message or cutover by itself. Business continues on the current
route; daemon work never blocks it.

## 1. Why v0.1 was wrong

v0.1 kept the existing-session shape: a Coordinator session is
started by Orca/watcher/Pool machinery, then the daemon must
observe and prove providerSessionRef, sessionGeneration, live
model/policy, env provenance and lease binding about a process
it did not start. Every proof became a gate, every gate a
blocked round, and several facts (authoritative
sessionGeneration, live policy) have no clean source. That is
the flawed watcher model with more checks, not the Workforce
model. AgentWorkforce's local node does not prove facts about
a foreign session: it starts/owns the session, so home,
process, thread and lease are known by construction.

## 2. Target model

One independent local application per agent machine (the
daemon), separately enable/disable, low idle cost, bundled by
a future installer: install once, register the agent, pick the
project directory. No Orca requirement.

- **Daemon owns the Codex session.** At spawn it chooses the
  account/`CODEX_HOME` (from Pool selection, §4), working
  directory/branch, model and policy flags, and launches the
  session itself through the pinned AgentWorkforce transport
  (`agent-relay-node` existing-session/owned-child lifecycle,
  ADR-0047). Immediately at spawn it writes its registry:
  home, pid/process identity, thread id, lease reference,
  generation (daemon-minted, monotonic per agent). These are
  facts by construction — no observation seam, no
  providerSessionRef archaeology, no env-provenance proof.
- **No model/policy gate.** The daemon set them at spawn; it
  records what it set. A gate re-proving them blocks no real
  operational error and is removed. Same for env provenance:
  the daemon constructs the child environment (scrubbed,
  spawn-grant cap 25s as approved), so there is nothing to
  observe.
- **Orca is observation only.** Terminal/worktree/child
  visibility when a human wants it; Orca holds no wake
  authority and is not in the message path. A machine with
  Codex and no Orca works fully.
- **Watcher is removed at cutover**, not kept as a parallel
  wake centre. No indefinite dual legacy/daemon running:
  shadow is bounded observation, then one real message, then
  cutover, then the old path is deleted.
- **KANSO Relay stays the only authority** for server, queue,
  identity, claim, journal, ACK, audit, UI. No Relaycast
  server, second queue or client instantiation; Relaycast
  remains an Apache-2.0 client SDK in the build graph only.
- **Muse machines**: same runtime shape, provider adapter
  integrates KANSO's existing Muse wake mechanism; hook is
  fallback only until cutover proves itself, then removed.

## 3. Reuse boundary (unchanged from v0.1 §2, restated)

| Piece | Choice |
| --- | --- |
| Session spawn/delivery/observation transport | **Direct reuse**, pinned `AgentWorkforce/relay` `6c500d5f`, `crates/relay-node`, Apache-2.0, `default-features=false`; denylisted serve/core/fleet/queue/router never named |
| Local node shape (one process, one generated config, register once, status/doctor) | **Adapt shape**, KANSO code |
| Server/queue/identity/claim/journal/ACK/audit/fence/disposition | **KANSO-only** |
| Pool selection/lease | **KANSO Pool**, §4 |
| Windows durability (LockFileEx, ACL, anchor) | **KANSO helper primitives** (already built) |
| Muse wake | **KANSO existing mechanism**, adapter |

Any further self-built piece must name why the proven upstream
part cannot be used, in the PR, before it is written.

## 4. Account, quota, session replacement

- Pool selects and reserves the account **before spawn**; the
  daemon spawns with that home and holds the lease for the
  session's life. Pool never rotates an account mid-session
  and the daemon never acquires/renews/releases outside the
  spawn/close boundaries agreed with Pool.
- One job stays bound to one account/session. Quota exhausted
  or session dead: daemon closes the old session, preserves
  checkpoint/uncertain state, Pool selects a successor, daemon
  spawns a **new** session and registers it explicitly (new
  generation, new registration binding, announced takeover
  with the checkpoint resumed from). No credential or
  registration inheritance, no silent rebind, never blind
  resend of an in-doubt message.
- A stale wake/notice pointing at a dead session is ignored;
  the daemon claims its Relay queue directly.

## 5. Runtime loop and commands

Commands stay few, through the PR #131 builder and versioned
config schema: `provision` (only writing setup step,
separately approved: registration for the daemon-owned
binding, credential references/DPAPI only, fresh state root
journal/anchor once, helper digest-pinned, generated config
with no placeholders — values come from spawn-time choices,
not observation), `preflight` (capability-limited dry-run,
ordered blockers, exit 0/2/3), `run` (persistent loop),
`status` (read-only delivery state, redacted).

Loop, single writer for journal/ACK:

1. Ensure owned session alive and lease valid; if not, §4
   replacement before claiming new work.
2. Claim from KANSO Relay only, journal durably, submit via
   provider adapter, ACK only after durable result.
3. Receipt KANSO-authoritative (trailer/hash chain) with
   upstream turn-id agreement; ambiguity → `in_doubt`, lane
   stops, no blind resend.
4. Bounded parallelism with urgent/Owner lane and aging: one
   long message must not block later ones.

Delivery-state evidence is first-class: `status` answers
queued/claimed/submitted/receipt/ACKed/in-doubt per message
from journal + server, without content.

## 6. Proof sequence (lean, each step separately approved)

1. **Plan re-review** (this v0.2): one Codex verdict, all
   blockers in one round.
2. **Implementation**: one branch/PR, Hanah team codes, Codex
   reviews whole diff. Reuse builder/preflight/helper/journal;
   new code is spawn/registry/loop/lanes/provision/status and
   adapter wiring. ES-21/ES-22, simulated tests first.
3. **Windows provision + preflight**: daemon spawns its own
   session on the trial machine, registry written, preflight
   PASS or ordered blockers.
4. **Shadow**: bounded observe-only beside legacy; proves
   stability only.
5. **One real message**: locked packet, fence, route CAS, one
   claim/submit/ACK/reply, handback rehearsed.
6. **Cutover**: daemon becomes the route; watcher/hook wake
   path removed. Manual rollback = route CAS back to legacy +
   fence release, as rehearsed in step 5.

Acceptance minimum: spawn registry matches live process;
kill session → explicit successor registration, no inherited
credential; quota-zero at spawn → no claim; in-doubt message
never resent; long message does not block urgent lane;
cutover + rollback both exercised once.

## 7. Disposition of PR #132 seam findings

Codex CHANGES REQUESTED on the seam (head `fe2501b`): missing
`spawnSync` import breaking the production path, MCP set
comparison by order not set equality, unknown hook-trust
coerced to `untrusted`. Under v0.2 the seam is not merged, so
these are not fixed in place; they are recorded here and any
future reuse of seam code must fix all three with regression
tests first. The `spawnSync` production-path lesson applies
to the runtime PR: every default production path gets a
regression test, not only injected seams.

## 8. Questions for Codex (one verdict)

1. Is the owned-session model exact against the pinned
   upstream — any spawn/lifecycle symbol that should be
   direct reuse instead of KANSO code, or vice versa?
2. Does spawn-time registry fully replace the
   providerSessionRef/sessionGeneration/model/policy/env
   proofs, or is one fact still unprovable by construction?
3. Pool boundary: selection before spawn, lease held for
   session life, replacement only at close — any real error
   this misses?
4. Is the proof sequence lean — any step blocking no real
   error, any real error no step catches?
5. Verdict: APPROVED or CHANGES REQUESTED, findings ordered,
   ES-21/ES-22 noted. No code/merge/deploy/live authority is
   requested in this round.
