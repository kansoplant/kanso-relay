# ADR-0016: Fallback is a harness-polled staleness-gated hook, not a Muse cron worker (FR-W6)

- Status: Accepted (2026-12-08, post-MVP fallback task)
- Deciders: Hanah (Chief Agent), per Owner priorities for this item:
  (1) no quota burn when the inbox is empty, (2) no communication
  loops, (3) no duplicate processing — in that order
- Supersedes in part: ADR-0011 §3 (60 s cron fallback) and ADR-0014
  §3 / `docs/deployment/hook.md` §5 / `docs/deployment/native-hook.md`
  §6 ("no working fallback" + the proposed cron-worker fallback)
- Related: ADR-0006 (hook wake mechanism), ADR-0011, ADR-0012,
  ADR-0014, specification FR-W6

## Context

Since M3 there has been no working fallback (FR-W6 as implemented:
NONE — ADR-0014 §3). If the hook mechanism is unavailable, no worker
is woken and detection stops; messages stay safe in PostgreSQL, but
latency is unbounded until the hook is restored.

The proposal on the table (ADR-0014 §3, `docs/deployment/hook.md`
§5, `docs/deployment/native-hook.md` §6) was: register a 60 s cron
job whose task body itself does the worker's job for any claimed
batch — the cron turn runs `hook.sh --once` in test mode, and if a
batch was claimed, the same cron turn reads the messages via MCP
inbox and acks them via `POST /queue/ack`.

That proposal was written before two facts were established:

1. **A scheduled run in this environment IS an agent turn.**
   The cron files under `~/workspace/cron.d/` are `mode: task`, and
   the Agent Relay polling cron's own body states it plainly: "each
   scheduled run uses Muse usage". A 60 s cron is therefore 1,440
   agent turns per day — one full turn every minute, whether or not
   there is any work. Checking the queue first and exiting when it
   is empty does not help: the turn is already spent to run the
   check. The existing scheduled work runs at 15–30 minute
   cadences; a 1-minute agent cron would be 15–30× the most
   frequent scheduled work in the system.
2. **Harness hook polls are NOT agent turns.** The primary hook is
   polled every 10 s by the harness — 8,640 plain-bash executions
   per day — and spawns a worker only when it prints a wake line
   (verified: idle 10 min → 0 wakes, WAKE-REUSE-2026-12-08). A
   second hook definition polled by the same harness has the same
   cost profile: zero quota when idle, exactly one worker turn per
   batch it wakes.

## Decision

### 1. The cron-worker proposal is REJECTED — it violates Owner priority (1)

Evaluated against the Owner's three priorities, in order:

- **(1) No quota burn when the inbox is empty — VIOLATED.** Every
  60 s tick is an agent turn (see Context, fact 1), so the
  fallback would burn 1,440 turns/day with an empty inbox — the
  exact case priority (1) forbids. The proposal's own example in
  the task ("every cron run costs a worker turn even when the inbox
  is empty") describes this proposal. A cheaper Muse cron (e.g.
  every 15 min, checking a trigger file and exiting) still spends
  one turn per tick and only shortens the burn; it does not remove
  it. Any design whose idle cost is "one agent turn per tick"
  fails (1), whatever the tick is.
- **(2) No loops — satisfied, but with more moving parts.** The
  shared lock + atomic claim + idempotent ack would bound retries
  (5 attempts → dead-letter), but a cron turn doing the worker's
  job while the hook also wakes creates concurrent workers for the
  same agent, and a cron turn is a second, divergent implementation
  of the worker path (MCP inbox + ack inside a cron body) that
  drifts from the hook worker prompt.
- **(3) No duplicate processing — satisfied.** The server atomic
  claim + 300 s lease + idempotent ack cover it, on any path.

One decisive violation is enough: the proposal is not implemented.
The rest of this ADR records the design that satisfies all three.

### 2. The fallback is a second harness-polled hook definition with a staleness gate

- **Registration (template only in this change; install follows
  `docs/deployment/native-hook.md` §6):** a second hook definition,
  `kanso-relay-fallback-hook` (`apps/hook/kanso-relay-fallback-hook.json`,
  starts DISABLED, `poll_interval_secs: 60`), whose script is a
  second wrapper (`apps/hook/kanso-relay-fallback-hook.sh`) that
  execs the SAME `apps/hook/hook.sh` with `HOOK_FALLBACK_MODE=1`
  and `HOOK_STALE_AFTER_SECONDS=60` (default), `WAKE_COMMAND=hatch`.
- **Shared state (mandatory, not optional):** the fallback uses the
  SAME `HOOK_BASE_DIR` (same lock, same seen file) and the same
  token file as the primary hook. Sharing the lock/seen is what
  keeps the fallback from racing the primary; a separate state dir
  would defeat the design. The wrapper refuses no configuration —
  the operator must simply not point it elsewhere (documented in
  the wrapper header and in `docs/deployment/native-hook.md` §6).
- **The gate (the only new logic, in `hook.sh`):** in fallback mode,
  after `GET /queue` returns pending entries, the hook computes the
  age of the OLDEST pending entry (minimum `createdAt` across
  `.data[]`; `GET /queue` is ordered `createdAt` ASC server-side).
  If the oldest is younger than `HOOK_STALE_AFTER_SECONDS` (60 s),
  the run goes silent — no claim, no seen write, no wake — and
  exits 0. If the oldest is stale, the run proceeds down the
  normal path: seen pre-filter, atomic claim of ALL pending as one
  batch, `record_seen` before dispatch, wake with the payload.
  The payload carries `"source": "fallback"` (primary wakes carry
  `"source": "hook"`), so fallback wakes are distinguishable in
  `results/wakes.jsonl` and in the worker's log line.
- **Why 60 s:** the primary polls every 10 s and claims within
  ~10 s of arrival (its lock does not span the worker run on the
  real path, ADR-0014, so a busy worker does not delay the next
  claim). 60 s therefore means the primary missed ≥ 6 consecutive
  polls — strong evidence it is down, not slow. Degraded detection
  latency is 60–120 s (threshold + 60 s poll interval): slower than
  ADR-0011's hoped ~30 s median, traded deliberately for zero
  interference with a healthy primary. A lower threshold would let
  the fallback steal batches the primary was about to claim; a
  higher one only delays degraded detection.
- **Fail-safe direction:** a missing or unparseable `createdAt`
  is treated as STALE (wake), not fresh. Failing toward delivery
  is safe (at-least-once; worst case one worker turn for a batch
  the primary would have claimed); failing toward silence could
  strand a batch forever if the primary is down.
- **Fresh entries ride along:** claim takes ALL pending as one
  batch, so when the oldest entry is stale the batch also contains
  any fresh entries that arrived since. That is correct — they
  would otherwise wait for the next fallback tick anyway — and it
  is still exactly one worker per batch.

### 3. How the chosen design meets the three priorities

- **(1) No quota burn when the inbox is empty — met.** The
  fallback runs are plain-bash harness polls (Context, fact 2):
  empty queue → silent; fresh queue → silent. A worker turn is
  spent ONLY when a stale batch exists, i.e. only when there is
  real work the primary failed to handle. Verified in
  `apps/hook/fallback.test.sh`: fresh pending → 0 claims, 0 wakes.
- **(2) No loops — met.** The fallback never creates messages; it
  only wakes for existing pending batches, and each wake claims
  the batch (removing it from pending). A claimed batch is not
  re-woken while its lease lives (it is not pending); a requeue
  inside the seen window is suppressed by the seen file; retries
  after lease expiry are bounded by the server's 5-attempt
  dead-letter (`MAX_QUEUE_ATTEMPTS`, ADR-0012/queue.service.ts) —
  verified end to end: exactly 5 fallback wakes for one
  never-acked message, then silence after dead-letter.
- **(3) No duplicate processing — met.** Same guarantees as the
  primary path, shared rather than re-implemented: server atomic
  claim + 300 s lease (the same entry cannot be claimed twice
  while leased), idempotent ack (`processed_events`), the shared
  seen file (240 s < 300 s lease, so a legitimate retry after
  lease expiry is woken, a re-delivery inside the window is not),
  and the shared flock serialising poll cycles. Verified:
  fallback after the primary claimed → 0 new wakes/claims;
  primary after the fallback claimed → 0 new wakes.

### 4. Coverage — what the fallback does and does not cover

Covered (verified by the test suites, simulated data):

- Primary hook definition disabled or removed (the realistic
  "hook down" case: operator error, harness hiccup on one
  definition) — the fallback definition is a separate
  registration and keeps polling.
- Primary wrapper broken — the fallback has its own wrapper file.
- Primary hook process stuck/crashed (standalone `--loop` daemon
  case) — the fallback polls independently of it.

NOT covered — these remain incidents with manual restore, and the
messages stay safe in PostgreSQL throughout (FR-W5):

- **Harness down.** No hook definition runs at all, including the
  fallback's. Nothing outside the harness can spawn a worker
  (ADR-0014). Restore the harness; latency is unbounded until
  then. This is the residual gap of any harness-based fallback.
- **`hook.sh` itself broken.** The fallback shares the script with
  the primary, by design (one mechanism to understand and test,
  ADR-0011's argument — a duplicated fallback implementation would
  drift). A broken `hook.sh` is caught by `hook.test.sh` /
  `fallback.test.sh` before merge; a breakage introduced outside
  the repo is an incident.
- **Token invalid / relay down.** Shared auth and shared
  transport: both hooks fail the same way (401 / unreachable,
  exit 0, logged). No fallback can fix auth or transport.
- **VM replacement.** Same as the primary hook: recovery is the
  M5 follow-up drill, not this change.

## Consequences

- Positive: FR-W6 is implemented for the first time with zero idle
  quota cost — the fallback is dormant (silent bash polls) while
  the primary is healthy and spends a worker turn only on real,
  stale work. No new scheduled work is created: no Muse cron, no
  agent turn per tick.
- Positive: one mechanism, not two — the fallback reuses `hook.sh`
  (claim, seen, wake, lease handling) with a single gate added,
  so there is no divergent worker implementation to maintain, and
  the existing hook tests keep passing unchanged (51/51).
- Positive: fallback wakes are observable as such (`source` in the
  payload, `kanso_relay_fallback_stale_batch` log line, the
  "queue fresh, primary owns it" silent line), so a fallback wake
  in the logs is itself the signal that the primary missed ≥ 6
  polls — an operator alert, not just a recovery.
- Negative: degraded detection latency is 60–120 s, not the ~30 s
  median ADR-0011 hoped for. Accepted: the extra ~60 s buys zero
  interference with the healthy primary.
- Negative: harness-down is still an unbounded-latency incident
  (no fallback can wake a worker without the harness). Recorded
  honestly here and in `docs/deployment/hook.md` §5 rather than
  papered over.
- Negative: the fallback shares `hook.sh` and the token with the
  primary, so a breakage in either is a common-mode failure. The
  mitigation is tests before merge plus the incident path, not a
  second implementation.

## Alternatives considered

- **Muse cron worker (the ADR-0014 §3 proposal): implement as
  proposed** — rejected: violates Owner priority (1), §1 above.
  1,440 agent turns/day with an empty inbox is not a fallback, it
  is a permanent quota drain. The proposal was written when the
  cron cost model ("each scheduled run uses Muse usage") had not
  been checked against the actual cron files.
- **Muse cron, coarser (e.g. every 15 min) + trigger file** — the
  cron turn checks a trigger file the (quota-free) probe writes
  and exits if absent. Rejected: it still spends one agent turn
  per tick (96/day) with an empty inbox — a smaller violation of
  (1), still a violation — and adds a trigger-file protocol with
  its own race (probe writes trigger, cron reads it) for no
  benefit over a harness poll, which is free at any cadence.
- **Hook self-recovery + server requeue + alerting only (no
  fallback wake)** — a watchdog that re-enables the primary
  definition when it finds it disabled, with the 300 s lease
  requeue as the safety net. Rejected as the primary mechanism:
  there is no verified harness API to re-enable a definition from
  a script (flipping `"enabled"` in the JSON file and hoping the
  harness re-reads it is unverified), and auto-re-enabling a
  definition an operator deliberately disabled is unsafe (it could
  re-wake workers during maintenance). Server requeue is kept as
  the safety net it already is; manual restore remains the
  incident path for harness-down.
- **Standalone watchdog daemon that spawns a one-shot agent turn
  on stale work** — rejected: there is no supported shell-to-agent
  trigger in this environment (no cron/runonce CLI; the `cron`
  tools are agent-side, not shell-callable), and inventing one
  (e.g. writing a file a Muse cron polls) collapses back into the
  per-tick-turn cost above. A daemon also needs its own
  supervision (who watches the watcher) for a failure mode — the
  harness being down — that it cannot fix anyway.
- **No staleness gate (fallback claims at once, every 60 s)** —
  rejected: without the gate the fallback would race the primary
  for every batch (claiming ~1 in 7 batches itself), spending
  worker turns the primary would have spent anyway and making
  "fallback woke" indistinguishable from normal operation. The
  gate is what makes the fallback dormant and its wakes a signal.
- **Separate fallback implementation (own GET/claim/seen/wake
  script)** — rejected: duplicated logic drifts; the shared
  `hook.sh` with one gate is the same mechanism, tested by the
  same suites. The common-mode failure (shared script) is
  recorded in §4 instead of mitigated by duplication.
