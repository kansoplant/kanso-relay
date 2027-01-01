# ADR-0052 — Windows suspended-child owner in the native helper

Status: proposed for Codex review (Owner approved adding Windows
process management 2027-01-02, after artifact qualification
blocked on the missing production child adapter). No merge,
deploy, provisioning, real message or cutover in this slice;
the legacy route stays main and nothing claims until the
artifact is qualified on real Windows.

## Context

ADR-0051 froze the child-adapter artifact format but no real
artifact existed: the contract, loader, config pin and wiring
were fail-closed with nothing to load. The pinned AgentWorkforce
machinery cannot fill the gap as-is — it assigns the job after
the process has started, its fallback kill reaches only the
leader, and dropping it does not set kill-on-close — so it
cannot prove suspended-before-execution, job assignment before
execution, or descendant exit. Per the Owner's reuse rule, the
proven upstream parts stay reused (existing-session seam,
ADR-0047) and only this weak part is replaced.

## Decision

The production artifact is built from two in-repo sources:

- `apps/local-node-daemon/native/child-adapter/adapter.mjs` —
  the single self-contained entry. It reports the exact
  describe handshake and, per `createSuspended(spec)`, spawns
  the pinned native exe through `host.spawnPinnedNative` (the
  only native execution path), then demultiplexes control and
  child stdio into the supervisor child contract
  (`pid`, `creationIdentity`, `suspended`, `jobAssigned`,
  `stdin`/`stdout`, `isAlive`, `resume`, `terminateTree`,
  `verifyExit`). Stderr is drained into a bounded buffer so a
  chatty child never blocks on a full pipe.
- `kanso-native-helper` gains a long-lived `childSpawn` op
  (one helper process per child, like `lockHold`). It creates
  an unnamed Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
  (no breakaway), pipes for child stdio, and the child via
  `CreateProcessW` with `CREATE_SUSPENDED`,
  `CREATE_UNICODE_ENVIRONMENT`, absolute application name,
  quoted command line, the spec's scrubbed environment block
  and cwd, inheriting exactly the three stdio handles
  (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`). It assigns the process
  to the job and verifies `IsProcessInJob` before reporting
  the creation receipt; any failure terminates the
  still-suspended child. `creationIdentity` is the
  `GetProcessTimes` FILETIME stamp in the existing
  `verifyProcess` 16-hex format.

Control and stdio cross the helper pipes as NDJSON envelopes
(`in`/`out`/`err` base64 data, `resume`/`terminate`/
`verifyExit` with ack ids, `exit` for leader exit). `resume`
is `ResumeThread` exactly once. `terminateTree` is
`TerminateJobObject`. `verifyExit` is leader exited AND
`ActiveProcesses == 0` — leader exit alone never proves
descendants are gone. Helper stdin EOF (daemon death included)
terminates the job; helper death closes the job handle, which
kills the tree. There is no adoption path.

The facade `describe` op list gains `childSpawn`; the JS
expected-describe list changes in the same commit, so an older
helper binary fails the handshake instead of being silently
treated as capable.

## Consequences

- Qualification can now build the real artifact tree
  (`adapter.mjs` + `kanso-native-helper.exe`), record the
  whole-tree manifest, and run the Windows matrix: no execution
  before resume, assignment before execution, descendant tree
  killed by terminate and by helper/daemon death, `verifyExit`
  false while a descendant lives, stdio passthrough,
  creationIdentity matching `verifyProcess`, root ACL
  precondition. Until that passes, `qualified` stays false and
  the daemon does not claim.
- One helper process per owned child; bounded by the v1
  single-binding supervisor.
- The envelope hop adds base64 framing on the app-server stdio
  path; frames stay ordered and the delivery final gate still
  rechecks immediately before the turn/start write in the
  daemon, before bytes enter the envelope.

## Alternatives considered

- Reuse the AgentWorkforce job handling as-is: rejected, it
  cannot prove the contract above (assign-after-start,
  leader-only fallback, no kill-on-close).
- A separate native exe for the child owner: rejected for now;
  one pinned binary keeps the artifact closure and provenance
  identical to the durability helper. The op surface is
  additive and describe-gated.
- Named pipes or control files for the control channel:
  rejected; multiplexing keeps the pinned closure exactly as
  ADR-0051 froze it and adds no ACL surface.
