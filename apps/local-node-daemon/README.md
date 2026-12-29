# Local Node Daemon — Codex B wrapper (interface slice)

Status: **interface, mocks, tests and docs only.** Nothing here links
or runs the upstream `AgentWorkforce/relay` library or binary, spawns
Codex, or touches a real home, thread or account. No route is active,
nothing is merged or deployed by this slice, and no qualification
result is claimed for it.

Source spec: Codex B wrapper spec dated 2026-12-29 (Local Node Daemon
plan v0.3, §10–§11; reuse gate G1/G2 chose B+C conditionally). Upstream
pin recorded in `src/codex-b/contract.mjs`:
`AgentWorkforce/relay@6c500d5f3b5f1407c476ad84a647087d1840c73a`,
`default-features=false`. Bumping the pin is a spec change plus the
full qualification matrix, never a revision-number edit.

## Observation seam, not a lifecycle

The wrapper is **observation-only**. It exposes exactly three
observations to the sidecar and owns no queue lifecycle:

| Observation | Meaning |
| --- | --- |
| `verify({ registration, delivery })` | Binding/model/policy preflight plus live thread, process and rollout-integrity/idle check. Reports `ready`, `waiting` (busy defer) or `refused`, with the rollout snapshot. No submit. |
| `submit({ registration, delivery, permit, parentEnv })` | Mandatory sidecar one-shot permit, fresh verify, then one `sendIfLoaded` with `Hide::Never`. Reports `submitted` with the pre-submit rollout snapshot (`beforeRollout`), or `waiting`/`refused`/`retry` when proven not submitted, or `in_doubt` on ambiguity. Submitted is not delivered. |
| `observe({ registration, delivery, submission })` | Exact receipt-event verification against `beforeRollout`. Reports `delivered` with path-free evidence, or `in_doubt`. |

Claim, admission, journal, settlement and ACK belong to the sidecar,
which acts on these observations (outcome → KANSO state mapping in
`outcome.mjs` is for the sidecar). The wrapper constructor refuses
lifecycle ports (`journal`, `admission`, `claim`, `admit`, `settle`,
`ack`) so the boundary cannot quietly grow back, and observations
carry no state-transition field.

Submit authority is the sidecar's, injected as one shared
`authority` (lane + one-shot permits + same-command guard) into
every wrapper instance; a wrapper without it cannot be constructed,
so a second or replacement instance cannot bypass the guard. The
sidecar alone issues permits (`issuePermit` is not a wrapper port);
the wrapper only inspects and atomically consumes the exact permit
for the exact binding, immediately before the one send. Caller
input is snapshotted and frozen synchronously before queueing, so
mutation while queued cannot change what is verified, permitted or
sent.

## What this slice contains

| Module | Responsibility (ES-22: one layer, one job) |
| --- | --- |
| `src/codex-b/contract.mjs` | Pin, seam allowlist/denylist, observation outcomes, codes, seam-surface guard, digest format |
| `src/codex-b/binding.mjs` | Exact registration/delivery validation (incl. correlation marker and payload-digest-of-exact-payload), bare home name, model preflight, policy equality |
| `src/codex-b/clean-env.mjs` | Clean env (`run_in_account` semantics): explicit `CODEX_HOME`/`CODEX_SQLITE_HOME`, credential overrides removed by name only |
| `src/codex-b/outcome.mjs` | Observation outcome → KANSO state mapping for the sidecar; delivered ≠ completed |
| `src/codex-b/receipt.mjs` | Rollout snapshot integrity, exact receipt event verification (binding + hash chain), canonical path-free evidence |
| `src/codex-b/wrapper.mjs` | `verify`/`submit`/`observe` observations |
| `src/codex-b/preflight.mjs` | Binding/model/policy preflight plus live thread/process/rollout verification (busy/verify, separate from permit consumption) |
| `src/codex-b/permit-authority.mjs` | Sidecar lane + one-shot permit authority port and in-memory reference implementation: exact-binding issue/inspect/atomic consume, per-thread serialization, same-command guard shared across wrapper instances |
| `src/codex-b/snapshot.mjs` | Synchronous frozen snapshots of caller input before queueing |
| `src/codex-b/mock-seam.mjs` | In-memory seam mock and fixtures for tests and a future qualification harness (no journal/admission mock) |

## Invariants enforced here

- One recipient, one Pool-leased home, one registered thread, one
  route (`send_if_loaded`). No discovery, no fallback home or route,
  no spawn (`send_to_spawned` is a separate future slice).
- Model/policy preflight on verify and again inside submit: the live
  thread must run the registered, allowed model under the exact
  registered policy. The wrapper never swaps models, widens
  sandbox/network/MCP/hook policy, steers, queues in parallel, or
  auto-accepts approval.
- Busy or hidden-waiting thread defers (`waiting`) without burning
  an attempt and without submitting.
- Submit requires a sidecar one-shot permit bound exactly to the
  recipient/generation/thread/home, message/attempt/command/
  correlation/evidence, payload digest, model, policy and Pool
  lease identity. Absent, unknown, wrong-binding or consumed
  permits refuse without reaching the seam. Busy/verify is
  separate from consumption: `verify` takes no permit, and a
  `waiting`/`refused` submit leaves the permit issued. Only a
  submit that passes fresh verify consumes its permit, atomically
  (synchronous check-and-mark in the authority), immediately before
  the one `sendIfLoaded`, always with `Hide::Never`.
- Concurrent or repeated `submit` of the same command cannot
  double-submit, across wrapper instances: the shared authority
  registers the guard synchronously, same command + same binding +
  same permit callers join/return the original observation, the
  same command id under a different binding or permit is refused,
  and submits to one thread are serialized in the authority lane
  so verify→consume→send never interleaves. A replacement wrapper
  on the same authority (recovery) sees the same consumed permits
  and retained `submitted`/`in_doubt` commands. Queued input is a
  frozen snapshot; mutating the caller's objects afterwards
  changes nothing.
- A consumed permit never re-arms. `retry` exists only for a
  transient error proven not submitted, and even then the permit
  stays consumed: only the sidecar may issue a replacement, and
  only after a proven-not-submitted outcome. After ambiguity, or a
  crash between consume and outcome (`consumed_unknown`), no
  replacement permit may be issued for the same attempt or command
  until the sidecar reconciles by receipt evidence. Any ambiguity
  after a possible submit is `in_doubt` and blocks
  requeue/claim/wake/fallback until reconciled by evidence.
- Joining an already-running process requires positive env
  provenance (`envProvenance: "verified"` for the exact process,
  with a readable env for the exact home and no credential
  override). Unknown, error or missing provenance refuses, even
  with a clean-looking env map; a missing env map never passes by
  omission.
- Exact event integrity: the rollout snapshot must carry the exact
  rollout identity for the thread/home, tail offset, sequence and
  tail hash; the receipt event must match command id, correlation
  marker, payload digest, thread, home and rollout exactly, and its
  hash chain must link event-by-event (contiguous offsets and
  sequences, `prevHash`/`eventHash`) from the pre-submit tail to the
  receipt event. Completeness is positive, never assumed: the
  snapshot tail, every chain entry and the receipt event itself
  must affirm `eventComplete: true` (the record is whole, not a
  torn/partial write — complete-event integrity, not turn
  completion). Unreadable or incomplete rollout or receipt, a
  missing/malformed integrity field, or any chain break fails
  closed — before submit as `refused`, after a possible submit as
  `in_doubt` (`receipt_incomplete` for a torn/unproven event).
- Submitted is not delivered; delivered is not completed. Only an
  exact, intact receipt observes `delivered`.
- Evidence carries the opaque home identity only — no absolute path,
  rollout path or credential. Credential override values are never
  read, logged or returned; only removed names are reported.
- A seam exposing a denied capability (`serve`, Core, Relaycast
  client, plugins, telemetry, steer, queue send, …) is rejected
  before it can submit.

## Explicitly not in this slice

Linking/building the upstream library, running any upstream or Codex
binary, the Rust sidecar (including its claim/admission/journal/
settlement/ACK lifecycle and the durable permit authority: the
in-memory `SidecarPermitAuthority` here is the reference/test
double for that port — the real authority must persist permit
consumption before the send, treat a recovered `consumed_unknown`
permit as locked, and use unguessable permit ids), Pool
registration mapping, server
admission implementation, approval routing, footprint/license
inventory of a built artifact, and every qualification-matrix case
that needs a real Windows/Codex target. Those remain gated on their
own Owner approval and qualification; the open points in spec §12
(model-preflight source, correlation marker, approval routing,
existing app-server, footprint constraint, quantitative thresholds,
spawn route) are unchanged by this slice — the correlation marker
and hash-chain fields above are the interface the seam must fill,
not proof a real rollout can fill them.

## Real Relay connection (ADR-0040, narrow)

`src/relay/` connects to the real Relay HTTP surface for exactly one
recipient agent: disabled-by-default config, `shadow` mode (health +
pending only, never claims) and `single_route` mode (claim at most
one, ACK only after durable settled, no POST auto-retry). Enabling
against the live queue, S1 deployment and node provisioning remain
separate Owner gates.

## Tests

```bash
node --test "test/**/*.test.mjs"   # from this directory
# or, from the repo root:
pnpm test:local-node-daemon
```

`test/integration/` holds the L3 fault-matrix rehearsal (ADR-0039):
journal sidecar + wrapper/`MockCodexSeam` + FakeS1/FakePool composed
through test-only adapters. It imports the journal package's `dist`
build (gitignored), so the test scripts build
`@kanso-relay/local-daemon` first; rebuild it after changing journal
TypeScript before running the rehearsal directly with `node --test`.

Simulated data only; no real message, home or credential in fixtures.
