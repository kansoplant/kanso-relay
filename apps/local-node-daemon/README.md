# Local Node Daemon — Codex B wrapper (interface slice)

Status: **interface, mocks, tests, docs and the native helper
facade.** The Rust helper directly links the pinned
`agent-relay-node` crate (ADR-0047), compiles with Rust tests
passing on Linux and a committed `Cargo.lock`, but is
unqualified on Windows; nothing here runs Codex or touches a real home,
thread or account. No route is active, nothing is merged or
deployed by this slice, and no qualification result is claimed.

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

## Production seam adapter and Pool (packet §4C)

`src/codex-seam/` wraps the wrapper with the production gates:
exact expected binding (registration, recipient, generation,
home, thread, workspace, model, policy — any mismatch refuses
before submit with send count 0), native-availability check, and
Pool readiness/pre-intent plus final-gate fencing/expiry/quota
checks composed into the permit authority's `finalGate`. Busy,
hidden-waiting, approval-pending and quota-low/stale defer
(`waiting`) without burning an attempt or consuming a permit;
receipt mismatch and any post-submit binding/native failure are
`in_doubt`, never a resubmit. The native transport
(`helper-transport.mjs`) spawns the Rust helper that directly
links the pinned `agent-relay-node` crate
(`default-features=false`, `send_if_loaded` + `Hide::Never`
only, ADR-0047); the Relaycast client SDK is a build-graph
dependency only, never instantiated. Until the helper is built
and qualified at Gate 3 the shipped transport is fail-closed
`native_unavailable` and never simulates submitted/delivered.
Provenance and rebuild plan: `docs/artifact-provenance.md`;
attribution: `NOTICE`.

`src/pool/` is the daemon-local Pool/quota decision logic: home
registration bound to one exact registration (a successor
inherits no token/registration/lease — unregistered successor
acquire refuses `successor_not_qualified`, R1), quota
freshness/eligibility, home selection by fresh remaining quota,
lease acquire/renew/release with fencing epochs and bounded
renewals, pre-intent vs final-gate checks, and
quota-exhausted-mid-turn hold with checkpoint (no resend to
another home until non-injection is proven or an operator
dispositions it). The Pool/daemon decides rotation; the agent
in a session never switches accounts, and a running attempt
keeps its home. This is daemon-local logic only — it adds no
quota or work-assignment behaviour to the Relay server.

## Explicitly not in this slice

Building/qualifying the linked helper on Windows, running any
upstream or Codex binary, the Rust sidecar (including its
claim/admission/journal/
settlement/ACK lifecycle and the durable permit authority: the
in-memory `SidecarPermitAuthority` here is the reference/test
double for that port — the real authority must persist permit
consumption before the send, treat a recovered `consumed_unknown`
permit as locked, and use unguessable permit ids), durable Pool
state/quota source wiring, server
admission implementation, approval routing, footprint/license
inventory of a built artifact (plan in
`docs/artifact-provenance.md`; no qualified Windows artifact
exists yet),
and every
qualification-matrix case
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
passive `GET /queue/shadow-summary` counts only, never claims —
`GET /queue` is forbidden in every mode because it requeues expired
leases) and `single_route` mode (claim at most one, ACK only after
durable settled, no POST auto-retry). Enabling against the live
queue, S1 deployment and node provisioning remain separate Owner
gates.

## Production entrypoint and shadow loop (ADR-0041)

```bash
node src/entrypoint.mjs check-config --config <file>
node src/entrypoint.mjs run-once     --config <file>
node src/entrypoint.mjs run          --config <file>
```

Modes are `disabled | shadow | single_route`, default `disabled`;
disabled makes no network call. Config files must carry
`version: 1` and an explicit mode, unknown fields are rejected, and
secrets are referenced by env-var name only (`agentTokenEnv` /
`nodeTokenEnv`). A per-mode network allowlist is enforced in
`RelayClient` before any fetch, so shadow cannot reach a write
endpoint even with a wrong config. `run` loops shadow observations
(one at a time, config re-read each iteration, interval/backoff/
jitter/consecutive-error/snapshot-staleness thresholds under
`shadow:` in config, SIGINT/SIGTERM stop at a safe boundary) under a
single-instance lock file per registration in `stateDir` (default:
the config directory). Logs are metadata-only JSON lines.

`single_route` composes the real handler through the production
composition factory (`src/composition/production.mjs`, AC-03) from
the versioned `composition` object in config schema v1: journal
dir, continuity anchor, composition state store and registration
file paths (relative to the config file), `nodeId`,
`providerSessionRef`, `expectedSessionGeneration`, local wrapper
config and the exact expected Codex binding (cross-checked against
the registration file and the relay identity before the journal is
opened). `pool.kind` must be `external` and `native.kind` must be
`unavailable` in Gate 1 — neither is a switch: the external Pool
authority and the qualified native transport are linked by
dependency injection, and production defaults refuse pre-claim
(`composition_config_missing`, `expected_binding_mismatch`,
`native_unavailable`, `pool_unavailable`) with no claim and, for
boundary errors, no network call. The in-memory reference Pool is
rejected by wiring and never substitutes for the external Pool
authority. `run` loops the composed handler one attempt at a time
(config re-read each iteration, SIGINT/SIGTERM stop at the next
safe boundary). The loop is pinned to a SHA-256 runtime
fingerprint of the full validated original config the client and
composition were built from (AC-03-R1): every re-read, including
the first, is compared before `runOnce`, and only disabling the
daemon or changing `shadow.intervalMs` is live-editable — any
other drift (identity, route, `baseUrl`, token references, paths,
expected/local binding, session, node, dependency declarations)
stops held `identity_changed` with no in-process rebind. Live stays
disabled unless the operator explicitly enables `single_route`
with a composition object; no live/shadow/canary activation is
implied. Native Windows service lifecycle and stale-lock recovery
are likewise not in this slice — a leftover lock file after a
crash fails closed for operator removal. No real shadow run is
approved or claimed by this code.

## Production composition root + disposition contract v1

`src/composition/` connects `runOnce` single_route to the real
journal sidecar through production adapters (ADR-0042), replacing the
ADR-0039 test-only adapters for this path: recovery before claim,
readiness/Pool/quota/busy pre-check before claim (pre-claim defer
burns no attempt and never ACKs), claim→`AttemptBinding` mapping with
deterministic per-attempt `commandId`, S1 admission/canonical
adapters (historical lookup before same-command resume; evidence
payload retained durably and replayed byte-identical), one journal
permit authority behind the wrapper port, bounded lease renewal, and
durable ack intent with lookup-gated ACK reconcile. ACK happens only
after durable settled `delivered`.

The frozen state table is
[`docs/disposition-contract-v1.md`](docs/disposition-contract-v1.md):
delivered, deferred, denied, proven_not_submitted,
failed_before_effect, admitted_without_submit, evidence_pending,
canonical_pending, in_doubt, ack_unknown — each with
request/response/auth/binding/idempotency, canonical state,
lease/attempt effects and allowed next actions.

Step E gate closure (PR2 daemon, 2026-12-31) wires the G1–G7
paths of [`docs/disposition-contract-v2.md`](docs/disposition-contract-v2.md)
against the PR1 server contract: a pre-claim gate at the end of
readiness (mailbox-fence verify for gatekeeper windows, G3
`POST /node/outstanding-check` zero-outstanding + journal anchor,
G5 provenance, G6 evidence thread-ref mode fixed pre-claim and
persisted, dispositionGate with owner-risk gaps default empty),
defer/disposition-confirm branches in the canonical confirmer
(identical-body replay once on response loss, conflict holds
`canonical_pending`, no ACK), `ackStatusDecision` ACK lookup,
claim/grant provenance validation with no local fallback, and G7
receipt anchors persisted before send with digest-only
`observeDigest` recovery after restart (never resubmit/permit).
Shadow never calls the gate endpoints; the daemon only verifies
the fence — the operator holds the recipient token for
acquire/release. Against a server without the PR1 endpoints the
gate holds before claim (fail-closed). The external Pool authority and the native
Codex transport are injected ports behind the
`CodexProductionAdapter` (exact expected binding; Pool fencing and
final current permission composed over the one journal permit
authority); absent/unqualified ports fail closed before claim.
Composition deps are explicit: validated relay config +
`RelayClient`, journal registration, journal dir + continuity
anchor path (or an opened journal), composition state store path,
external Pool authority, native transport, expected binding, local
wrapper config, `nodeId`, `providerSessionRef` and
`expectedSessionGeneration`. The journal durability binding is
resolved and gated inside `Journal.open` (lock, append+flush and
anchor publication go through it; unlinked Windows native refuses
`native_unavailable` before any filesystem mutation). It loads the
journal sidecar from `packages/local-daemon/dist`, so build that
package first (the test scripts do). No route activation, merge
or deploy is implied.

## Production launcher + preflight (launcher plan v3)

With a versioned `composition.launcher` object in the config
(`schemaVersion: 1`; contract in
`config/launcher-config.schema.json`, unknown version/key fails
closed, `REPLACE_*` placeholders rejected, secrets by reference
only — env name or DPAPI file), `run`/`run-once` build their
dependencies through the single production builder
(`src/launcher/builder.mjs`): native transport from the
hash-pinned helper qualified by an observed `describe` handshake
(digest first — unpinned bytes are never executed — then a
bounded 5s describe compared field-by-field; config `abiVersion`
alone qualifies nothing, and `helper.codexExecutable` is a
required absolute path), external Pool observe-only wire
client, Windows durability binding, registration cache checked
against the pinned expected binding. Any blocker
(`binding_changed`, `helper_hash_mismatch`,
`credential_reference_unresolved`, …) holds before any claim.
Without a launcher object the Gate 1 shape is unchanged: native
and Pool stay unavailable unless injected by tests.

`preflight --config <file> [--evidence <file>]
[--approve-outstanding-check-write]` proves pre-fence readiness
without claiming: the builder's observe capability exposes only
health, mailbox-fence status and outstanding-check — no
claim/submit/ACK/fence/CAS/recovery port exists in preflight by
construction. The journal is scanned read-only through the
builder's native handle inspector on Windows (anchor parent,
journal, state and registration guarded by the same ACL policy),
native readiness comes from observed process/session facts —
loaded thread, live model/policy observed through the
Owner-approved session observation seam (ADR-0047: whitelisted
JSON-RPC on the existing proxy — `initialize`,
`thread/loaded/list` as the gate, `thread/resume` with
`excludeTurns` and no overrides only on an already-loaded
thread to observe live model/approval/sandbox/cwd,
`mcpServerStatus/list` connected names as the `mcpServers`
set, `hooks/list` enabled-hook trust aggregate as `hookTrust`;
no turn, no `thread/unsubscribe`, fail-closed, and
resume-to-force-load a not-loaded thread remains forbidden —
upstream `read_one` exposes no model/policy, so this seam is
their source and `model_not_allowed`/`policy_mismatch` rest on
observed values), exact process identity, observed
env map (`envProvenance=unknown` blocks as
`env_provenance_unknown`, no waiver) and a complete idle rollout
— and the Pool lease is observed over the wire (never
acquired/renewed/released) under one readiness predicate shared
with runtime: both observation timestamps fresh, lease unexpired,
known-zero quota holding at every gate including the final gate,
and the authoritative wire `sessionGeneration` matched, never
echoed from the request. The registration cache is strict-parsed
exactly as runtime parses it and compared with the server record
including the stored thread hash (hash-bound or explicit
null-by-design). The empty-mailbox proof requires pending,
claimed and dead-letter counts all zero with well-formed fence
facts. The only local write is the evidence JSON
(hashes/metadata/blocker codes only, `exactRunReady:
"not_evaluated"` always): its destination is validated before
any server write against every protected runtime path
(config/journal/anchor/state/registration/helper/credential
files), link and hardlink aliases are refused, and the write is
atomic (protected tmp file + rename), never a truncation.
Outstanding-check is a
disclosed server write: at most once, only after every other
check passes, only when the approval flag names it, otherwise
blocker `outstanding_check_write_not_approved`. Exit codes: 0
pre-fence ready, 2 blocker list, 3 config invalid. Provisioning,
successor binding approval, merge, deploy, Windows dry-run
execution, exact-run and cutover remain separate approvals. The
AgentWorkforce reuse boundary and per-seam map are in
`docs/launcher-reuse-map.md`.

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

`test/composition/` holds the composition fault matrix against a
DTO-faithful mock Relay (fetch-level) with the real journal on a temp
disk: crash/response-loss at admission/evidence/ACK/claim, lease
expiry and permission revoke before submit, duplicate command,
post-claim deferral and in_doubt without resubmit.

Simulated data only; no real message, home or credential in fixtures.
