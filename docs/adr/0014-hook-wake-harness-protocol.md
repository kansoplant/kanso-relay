# ADR-0014: Real hook wake mechanism, flock scope, and fallback status (correction)

- Status: Accepted (2026-12-08, task WAKE-REUSE-2026-12-08)
- Deciders: Hanah (Chief Agent), per Owner approval 2026-12-08 11:29
- Supersedes in part: ADR-0011 §1 (serialisation claim) and §3
  (fallback polling as implemented); corrects the M5 record in
  `docs/benchmark/milestone-5-acceptance.md` (M-1), `docs/recovery/
  recovery-verification.md` §1.1(a), `docs/benchmark/
  milestone-5-recovery.md` §1, `docs/deployment/hook.md` §4.2/§5,
  `apps/hook/README.md`
- §3's "no working fallback" status is closed by ADR-0016
  (2026-12-08): the fallback is implemented as a harness-polled,
  staleness-gated hook, and the cron-worker proposal in §3 is
  rejected (it would burn one agent turn per 60 s tick even with
  an empty inbox). Harness-down remains uncovered — see ADR-0016 §4.
- Related: ADR-0006 (hook wake mechanism), ADR-0011, ADR-0012

## Context

The M5 acceptance record (2026-12-08) declared mandatory item M-1
(real runtime wake end-to-end) FAIL on the grounds that "no real
runtime wake is callable on this machine": the investigation looked
for a `wake` subcommand in the `hatch` binary
(`/opt/hatch/bin/hatch`, `-h`/`-V` only) and for a file defining a
`wake` function in the repo, and found neither. That inference was
wrong, and the Owner approved a reuse plan (2026-12-08 11:29) to
correct the record and verify the real mechanism end to end.

Two hypotheses needed checking against code and observed behaviour:

- **H1 — the real wake mechanism.** The PoC hooks
  (`~/hooks/scripts/poc-realtime-wake-test.sh`,
  `~/hooks/scripts/poc-gateway-batch.sh`) were woken by the harness
  in 2026-12-07 runs (3/3 events woken exactly once, latencies
  9.7–44.6 s). Something woke those workers, and it was not the
  `hatch` binary.
- **H2 — the flock in `hook.sh` on the real harness path.**
  ADR-0011 §1 claims one poll cycle holds an exclusive flock on
  `state/worker.lock` "for the whole cycle, including the wake",
  with the wake running synchronously. That claim was written
  against the simulated runtime (`apps/hook/sim-runtime.sh`), whose
  `wake` blocks until the simulated worker finishes. Whether it
  holds on the real path depends on what the real runtime's `wake`
  does when called.

## Decision

### 1. The real wake is the harness stdout protocol, not the `hatch` binary

- A hook definition (`~/hooks/definitions/<id>.json`, schema: see
  `~/hooks/definitions/poc-gateway-batch.json`) registers a script
  with `poll_interval_secs` (10), `script_timeout_secs` (30) and a
  `delivery.surface`. The definition has **no `env` field** — all
  environment for the hook must be set by a wrapper script.
- The harness invokes the registered script every poll interval
  with `HATCH_HOOK_RUNTIME` pointing at
  `~/hooks/runtime/hatch_hook_runtime.sh`. That file defines
  `silent()`, `log()` and `wake()`; `wake()` prints exactly one
  line, `HATCH_HOOK_RESULT:{"decision":"wake","reason":...,
  "payload":{...}}`, and **exits the hook process at once**
  (`_hatch_hook_emit` ends in `exit 0`). The harness reads the
  line from the script's stdout and spawns the worker with the
  payload. `silent()` works the same way with
  `"decision":"silent"`.
- The `hatch` binary is a daemon service binary and plays no part
  in waking: it has no wake subcommand and never needed one.
  `HATCH_HOOK_RUNTIME` being unset in an interactive shell is
  expected — the harness sets it per invocation (the wrapper
  `apps/hook/kanso-relay-hook.sh` also defaults it when unset).
- Consequence for M-1: the FAIL stands, but for the correct reason
  — **no end-to-end real wake has been demonstrated**, because no
  hook definition for KANSO Relay was ever registered, so the full
  chain (message sent → hook detects → real worker woken → reads
  via MCP inbox → ack) has never run. The FAIL is about missing
  verification, not a missing mechanism. The definition
  (`~/hooks/definitions/kanso-relay-hook.json`, starts DISABLED)
  and wrapper are created in this change; end-to-end verification
  is the remaining step (task WAKE-REUSE-2026-12-08).

### 2. H2 verdict: the flock does NOT span the worker run on the real path

Verified 2026-12-08 by code reading plus a live run of
`apps/hook/hook.sh` against a stub relay with the real runtime:

- Code: `~/hooks/runtime/hatch_hook_runtime.sh`, `wake()` →
  `_hatch_hook_emit` → `printf 'HATCH_HOOK_RESULT:...'` →
  `exit 0`. A direct call confirms it: any statement after
  `wake` in the same script never executes.
- Live run (stub relay returning 1 pending message, claim
  `batch-1`, `WAKE_COMMAND=hatch`, real runtime): the hook
  printed the `HATCH_HOOK_RESULT` wake line and exited 0; a
  `bash -x` trace ends at `exit 0` inside `_hatch_hook_emit`;
  `state/worker.lock` was acquirable immediately afterwards
  (lock free); no code after `dispatch_wake` ran in that process.
- Therefore ADR-0011 §1's "flock held for the whole cycle,
  INCLUDING the synchronous wake" is **false on the real harness
  path**. The flock serialises hook **poll cycles** only: a second
  poll that lands while a cycle is running defers, but once the
  hook has emitted `wake` and exited, the next poll (10 s later)
  can claim a new batch and wake a second worker while the first
  worker is still running.
- What still enforces "no two workers for the same agent" (FR-W4)
  on the real path: (a) the server-side atomic claim + 300 s lease
  — the same entry cannot be claimed twice while its lease lives;
  (b) the local `seen.txt` dedup within 240 s — which only works
  because `record_seen` now runs **before** `dispatch_wake` (the
  old order recorded after the wake call, and on the real path
  that code never ran, leaving `seen.txt` permanently empty).
  Neither (a) nor (b) stops a genuinely **new** batch from being
  woken while an earlier worker runs. Whether the harness itself
  serialises worker spawns for one hook is **unverified** and is
  an open verification item — until it is checked, FR-W4 on the
  real path rests on the claim/lease, not on the flock.
- The flock claim remains true for the other wake configurations:
  a synchronous executable `WAKE_COMMAND`, and the simulated
  runtime `sim-runtime.sh` (whose `wake` blocks until the worker
  finishes). The M3/M5 serialisation measurements
  (`docs/benchmark/milestone-5-measurements.md`, batch 2 delayed
  34.8 s, no overlap) used a synchronous wake and are valid for
  that configuration; they do not prove serialisation on the real
  harness path.

### 3. There is no working fallback today (FR-W6 as implemented: NONE)

- ADR-0011 §3 specified a 60 s cron running `hook.sh --once` with
  the same `HOOK_BASE_DIR`. That cron was **never registered**:
  a search of `~/workspace/cron.d/` and
  `~/workspace/goals/*/crons/` on 2026-12-08 found no entry
  running `hook.sh` for KANSO Relay (the only polling cron is the
  unrelated 15-minute Agent Relay polling cron). The design was
  recorded as if deployed.
- Even if it were registered, a cron running `hook.sh --once`
  **cannot wake a worker**: outside the harness there is no
  runtime `wake` — with `WAKE_COMMAND=hatch` and no
  `HATCH_HOOK_RUNTIME` the hook exits 2, and in default test mode
  it only appends the payload to `results/wakes.jsonl`. Only the
  harness spawns a worker from a `HATCH_HOOK_RESULT` line.
- Current actual fallback: **none**. If the hook mechanism is
  unavailable (definition disabled, runtime down, harness down),
  no worker is woken and detection stops; messages are not lost
  (they stay `pending` in PostgreSQL and are delivered when the
  hook runs again), but latency is unbounded until the hook is
  restored. The 300 s lease only requeues claimed-but-unacked
  batches; it wakes nobody.
- Proposed fallback (NOT implemented — needs a separate Owner
  decision, see `docs/deployment/hook.md` §5): a 60 s cron whose
  task body itself does the worker's job for any claimed batch —
  the cron turn runs `hook.sh --once` in test mode, and if a batch
  was claimed, the same cron turn reads the messages via MCP inbox
  and acks them via `POST /queue/ack`. That uses a mechanism that
  can actually run a worker (a cron agent turn) instead of one
  that cannot (a bare `hook.sh` invocation).

## Consequences

- Positive: the record now describes the mechanism that actually
  woke the PoC workers; the M-1 FAIL is honest about what is
  missing (an end-to-end run), so the reuse plan can close it by
  running one instead of by finding a nonexistent binary feature.
- Positive: `record_seen`-before-`dispatch_wake` is now understood
  as required by the protocol, not as an optimisation — any future
  hook code must treat everything after the `wake` call as dead
  code on the real path.
- Negative: FR-W4 (one worker per agent) is weaker than ADR-0011
  claimed on the real path until harness-side serialisation is
  verified. A long-running worker plus a second incoming batch can
  produce concurrent workers for the same agent; the server claim
  still prevents the *same* entry being processed twice, and the
  idempotent ack still prevents a duplicate business effect, but
  two workers may run at once.
- Negative: until a real fallback is approved and tested, "hook
  down" is an incident with unbounded detection latency, not a
  degraded mode. Operators must restore the hook rather than wait
  for a fallback tick that will never come.
- The wrapper (`apps/hook/kanso-relay-hook.sh`) is the component
  that carries the environment the definition schema cannot; any
  new per-agent hook must go through the same wrapper pattern, and
  the repo copy is the single source of truth.

## Alternatives considered

- **Amend ADR-0011 in place**: rejected — ADRs record decisions
  at a point in time; the M3 decision was made on the simulated
  semantics and the correction is itself a decision (new wake
  model, new fallback status). A superseding ADR keeps the history
  readable. ADR-0011's status line points here.
- **Keep the M5 "no wake exists" conclusion and treat the harness
  protocol as unverified**: rejected — the protocol is verified by
  the PoC runs themselves (workers were woken, with measured
  latencies) and by the live stub run in §2; denying it would
  leave the reuse plan without a mechanism to reuse.
- **Claim the flock still serialises workers because the harness
  "probably" queues wakes**: rejected — no evidence was found that
  the harness serialises spawns; the PoC's 26.43 s delay on a third
  event is consistent with queuing but was never isolated as
  harness behaviour. Recorded as an open verification item
  instead.
- **Implement the proposed cron fallback now**: rejected in this
  change — creating scheduled work needs a separate Owner
  decision, and the fallback's task body needs its own design and
  test. Proposed, not built.
