# Measurements — Native Hook reuse end-to-end verification (Worker C)

Status: **complete — all items PASS on the real harness wake, real API,
real PostgreSQL.** Task WAKE-REUSE-2026-12-08, Owner approval 2026-12-08
11:29; criteria M-1/M-2 unchanged (see §7).

- Branch: `reuse/verify`, from `main` at `0e9b9cd` (reuse/native-hook
  merged). Worktree:
  `~/workspace/projects/worktrees/kanso-relay-hook-reuse`.
- Time: 2026-12-08 ~11:41–12:30 (+07; the run clock in the raw files is
  UTC — epoch ms is the same instant). All runs on the same morning,
  same checkout, same database server.
- PostgreSQL: **16.16** (real, local). Scratch DB
  `kanso_relay_hook_verify` (dedicated to these runs — the dev DB was
  never touched; migrations run with the repo's `migration:run`).
- Relay API: the real NestJS app (`node dist/main`, built from this
  branch) on `http://localhost:3000`, scratch DB, fresh random
  `MASTER_KEY`. Log:
  `~/workspace/operations/agent-state/kanso-relay-hook/logs/api.log`.
- Hook: definition `kanso-relay-hook` (poll 10 s, `delivery.surface`
  `"main"`), wrapper `~/hooks/scripts/kanso-relay-hook.sh`, hook script
  **the worktree's** `apps/hook/hook.sh` — see §0 for why the path
  matters. Enabled only after the harness dry-run passed (§1).
- Machine: Linux `htch-runtime` 7.0.0-44-generic x86_64, 4 vCPU,
  7.7 GiB RAM. pnpm 9.15.4, node v24.22.1.
- Raw results (committed): `docs/benchmark/reuse-results/` — one JSONL
  + one summary JSON per run, plus the workers' own
  `~/workspace/operations/agent-state/kanso-relay-hook/results/wakes.jsonl`
  lines (the workers append one line per batch) and the harness
  invocation log `~/hooks/logs/kanso-relay-hook.jsonl`. Every number in
  this file can be recomputed from those files.
- Data: **simulated only**. Two simulated agents
  (`hook-verify-sender`, `hook-verify-worker`) on the scratch DB, one
  DM thread between them. No real agent was messaged, no Agent Relay
  live data was touched, no production deployment, no GitHub push.

## 0. Method — what "worker-start" means, and the hook.sh path

- **Send time** (`sent_ms`): epoch ms taken immediately before the
  REST send is issued.
- **Worker-start** (`worker_start_epoch_ms`): the timestamp the woken
  worker records itself with `date +%s%3N` as its FIRST action (per the
  hook prompt, step 1). This is the PoC definition of worker start.
  It is NOT the M3/M5 `detected_at_epoch_ms` (the timestamp the hook
  stamps after claiming, before dispatch) — that definition measured
  hook detection, not worker start, and is recorded here only as
  `detected_latency_ms` for comparison. The spawn gap
  (`worker_start − detected_at`) is reported separately as `spawn_ms`.
- **Latency** = `worker_start_epoch_ms − sent_ms` per message.
- **Median**: middle value (average of the two middles for even N).
- **p95**: nearest-rank — sort ascending, take rank `ceil(0.95 × N)`.
  Same definition as M3/M5.
- **Lost / duplicate**: a message is lost if it is sent but never
  woken/claimed/acked; a duplicate if its id appears in two wakes or
  is acked twice with effect. Each run asserts the union of woken
  message ids equals the sent set exactly, all entries ack, a re-ack
  returns all `missing` (idempotent ack, no duplicate effect), and the
  pending count ends at 0. Ack state is verified in PostgreSQL
  (`queue_entries`, `processed_events`), not only from logs.
- **How the worker reads**: the woken worker reads the claimed
  messages through the relay MCP server (`POST /mcp`, JSON-RPC
  `tools/call inbox`) and acks through REST `POST /queue/ack` with the
  token from `~/.config/kanso-relay/token`. No native MCP client is
  configured in the harness — the worker calls the MCP endpoint over
  HTTP with curl, which is the same MCP protocol the SDK client uses.
  The inbox read is verified by the worker's own `inbox_found` field
  in its wakes.jsonl line and by the acked state in the DB.

### The hook.sh path (read this before reproducing)

The installed wrapper defaults `KANSO_RELAY_HOOK_SH` to the main
checkout `~/workspace/projects/kanso-relay/apps/hook/hook.sh`, but
that checkout is on branch `m5/recovery` with the OLD hook.sh (it
records `seen` AFTER `dispatch_wake` — dead code on the real harness
path, verified: main checkout `hook.sh` lines ~324–328). All runs
below used the worktree's hook.sh (branch `reuse/verify`, `main`
`0e9b9cd`, with the fix) via a clearly-marked verification-only
override in the installed wrapper:

```
# VERIFICATION-ONLY (WAKE-REUSE-2026-12-08, Worker C): ...
export KANSO_RELAY_HOOK_SH="$HOME/workspace/projects/worktrees/kanso-relay-hook-reuse/apps/hook/hook.sh"
```

Backup of the pre-verification wrapper: `/tmp/kanso-relay-hook.sh.bak-before-verify`
(kept on the machine, not committed). After `reuse/verify` merges to
`main`, the override must be removed (or the wrapper re-copied from
the repo) so the installed wrapper points at the main checkout again.
A worktree path must never become the permanent install path.

## 1. Dry-run, then enable — PASS

- Manual dry-run through the wrapper (`HATCH_HOOK_DRY_RUN=1`, 1
  pending message): `HATCH_HOOK_RESULT:{"decision":"silent","reason":
  "kanso-relay dry-run: would wake for pending batch","payload":
  {"pending":1}}`, exit 0. The message stayed `pending` (verified via
  `GET /queue`).
- Harness dry-run (`hooks.dry_run kanso-relay-hook`): same decision,
  78 ms, `would_wake: false`, `would_disable: false`. Invocation
  `33fea262-6b4a-454b-a775-837aafc8f72f`.
- Only then `hooks.enable`. The first live poll claimed the probe
  message (batch `3804b569`, detected 1796705057771) and the harness
  spawned a real worker: worker start 1796705059641, finish
  1796705079646 (run 20 005 ms), `inbox_found: 1`, acked 1, missing [].
  DB: entry `acked`, `acked_at` 2026-12-08 04:44:39.635Z,
  `attempt_count` 1, `processed_events` 1. `seen.txt` holds the message
  id (recorded BEFORE the wake — the fix works on the real path).
  Probe latency (sent 1796705042650 → worker start): **16 991 ms**
  (detected 15 121 ms, spawn 1 870 ms).

## 2. Latency send → REAL worker-start, N=20 (M-2) — PASS

Command: `scripts/measure-reuse-latency.sh 20` — real harness, one
message at a time, waiting for each ack before sending the next (so no
worker queues behind another). Raw:
`reuse-results/reuse-latency.jsonl` (20 samples) +
`reuse-latency.summary.json`.

| Metric | Measured | Threshold (M-2) |
|---|---|---|
| send → worker-start median | **10 501.5 ms** | ≤ 30 000 ms |
| send → worker-start p95 (nearest-rank, 19th of 20) | **12 789 ms** | ≤ 60 000 ms |
| min / max | 4 567 ms / 13 939 ms | — |
| send → detected median / p95 | 4 657 ms / 8 582 ms | — (old definition, for comparison) |
| detected → worker-start (spawn) median / p95 | 3 798.5 ms / 9 368 ms | — |
| acked | 20 / 20, 0 lost, 0 duplicate | — |

All 20 send → worker-start values (ms, sorted):
`4567, 5304, 6940, 7012, 7706, 8672, 8992, 9804, 10349, 10434,
10569, 10794, 11096, 11147, 11153, 11508, 11961, 12467, 12789, 13939`.

Reading: the distribution is the 10 s poll cadence (uniform 0–10 s
detected wait, median 4.7 s) plus the harness spawn (median 3.8 s,
p95 9.4 s, max 10.5 s). The real-wake p95 (12.8 s) is ~2 s above the
test-mode p95 (10.8 s) — that ~2 s is the spawn the old definition
never measured. Margin under the thresholds: ~2.9× (median) and ~4.7×
(p95).

## 3. Batch 5 → exactly 1 wake (A4) — PASS

Command: `scripts/measure-reuse-burst.sh 5` (5 sent in 273 ms). Raw:
`reuse-burst-5.jsonl` + `reuse-burst-5.summary.json`.

| Metric | Measured |
|---|---|
| Wakes | **1** (batch `ef104aee`, count 5) |
| Claimed / acked | 5 / 5, 0 lost, 0 duplicate |
| Last send → worker-start | 15 648 ms |

## 4. Bursts N=20 and N=50 — PASS

Commands: `scripts/measure-reuse-burst.sh 20` then `... 50`. Raw:
`reuse-burst-20.*`, `reuse-burst-50.*`.

| Run | Burst span | Wakes | Last send → worker-start | Claimed / acked | Lost | Duplicate |
|---|---|---|---|---|---|---|
| 20 msgs in **1 240 ms** | 1 240 ms | **1** (count 20) | **14 298 ms** | 20 / 20 | 0 | 0 |
| 50 msgs in **3 198 ms** | 3 198 ms | **1** (count 50) | **8 157 ms** | 50 / 50 | 0 | 0 |

Per-message send → worker-start distribution:

- N=20: median 13 655 ms, p95 14 221 ms, min 13 058 ms, max 14 298 ms.
- N=50: median 6 549.5 ms, p95 8 026 ms, min 4 959 ms, max 8 157 ms.

Re-ack check on the N=50 batch (`4fd7794c`, 50 entries re-acked):
`acked: []`, `missing: 50/50` — idempotent ack, no duplicate effect.
DB after all runs so far: `processed_events` 96 (1 probe + 20 latency
+ 5 + 20 + 50), one per message.

Note: a burst that straddles a poll boundary can split into two
batches — see §5 run 1. That is snapshot semantics (the claim takes
what is pending at claim time), not a bug: nothing is lost, the
remainder is claimed on the next poll.

## 5. Busy worker — the harness SERIALISES worker spawns — PASS

Question (ADR-0014 open item): when a second batch arrives while the
first worker still runs, does the harness spawn a second worker in
parallel or queue the wake? Answer, measured twice: **it queues**.
No overlap was observed in either run; the next worker starts ~12–14 s
after the previous worker finishes.

### Run 2 (clean; `scripts/measure-reuse-busy.sh 2`)

Batch 1 = 30 msgs, batch 2 = 3 msgs sent immediately after batch 1's
wake was observed in the harness log. Raw: `reuse-busy-run2.jsonl` +
`reuse-busy-run2.summary.json`.

| Observation | Measured |
|---|---|
| Batch 1 (30 msgs) detected → worker start → finish | detected 1796706498214, start 1796706503543, finish 1796706546040 (run 42 497 ms), acked 30 |
| Batch 2 (3 msgs) detected → worker start → finish | detected 1796706507697, start 1796706560529, finish 1796706588880 (run 28 351 ms), acked 3 |
| Batch 2 worker-start minus batch-1 worker-finish | **+14 489 ms (no overlap)** |
| Batch 2 detected → worker-start (queueing delay) | **52 832 ms** |
| Batch 2 last send → worker-start | 60 946 ms |
| Lost / duplicate | 0 / 0 |

### Run 1 (first observation; `reuse-busy-run1.*`)

Batch 1 = 50 msgs sent over ~5 s; the poll fired mid-burst and
claimed the 32 messages committed at claim time (batch `c9d06285`),
the remaining 18 were claimed on the next poll (batch `526411c3`),
and batch 2 (3 msgs) was claimed third (batch `f326aadb`). All three
workers ran strictly sequentially:

| Wake | Count | Detected | Worker start | Worker finish | Run |
|---|---|---|---|---|---|
| 1 (`c9d06285`) | 32 | 1796706278324 | 1796706282260 | 1796706326700 | 44 440 ms |
| 2 (`526411c3`) | 18 | 1796706288065 | 1796706339812 | 1796706390171 | 50 359 ms |
| 3 (`f326aadb`, batch 2) | 3 | 1796706297801 | 1796706402111 | 1796706454716 | 52 605 ms |

- Worker 2 start − worker 1 finish: **+13 112 ms** (no overlap).
- Worker 3 start − worker 2 finish: **+11 940 ms** (no overlap).
- Worker 2 detected → start: 51 747 ms queued; worker 3 detected →
  start: 104 310 ms queued.
- All 53 messages acked, 0 lost, 0 duplicate.

Consequence: FR-W4 (one worker per agent) holds on the real harness
path — not by the flock (which is released at the wake, ADR-0014),
but by the harness queueing wakes while a worker runs, backed by the
server-side atomic claim + 300 s lease and the local seen dedup. The
~12–14 s gap after a worker finishes is the harness spawn scheduling
overhead under load (vs median 3.8 s uncongested, §2). A long worker
therefore delays later batches (batch 2 waited ~61 s from send to
start in run 2); that is queueing delay, not loss.

## 6. Anti-duplicate wake — idempotency key — PASS

Same `idempotencyKey` (`22222222-…`) sent twice. Raw:
`reuse-dedup.summary.json`.

- Send 1: `201`, new message `7c6c4349`, `duplicate: false`.
- Send 2 (same key, different text): same message id,
  `duplicate: true` — no new message, no new queue entry (pending
  stayed 1).
- Exactly **1** wake for the message (batch `772b1d71`, count 1),
  `inbox_found` 1, acked 1, missing []. DB: 1 queue entry, `acked`.

Note: one worker recorded `inbox_found` as a list of ids
(`["7c6c43…"]`) instead of a count (`1`). Same fact, different shape
— the prompt does not pin the type. Cosmetic; a future prompt
tightening could fix it, not a verification finding.

## 7. Seen-but-no-worker recovery — PASS (real, not theoretical)

Simulated failure: hook DISABLED, one message sent, then the wrapper
run manually — the hook claimed the batch (`f0512864`, detected
1796706603481), recorded `seen`, printed the `HATCH_HOOK_RESULT`
wake line to a shell no harness reads, and exited. No worker spawned
(`wakes.jsonl` stayed at 30 lines). Entry state after the manual run:
`claimed`, `attempt_count` 1, `leasedUntil` 2026-12-08 05:15:03.45Z;
`seen.txt` holds the id (recorded 1796706603, TTL 240 s → expires
05:14:03, 60 s before the lease). Then the hook was re-enabled and
monitored every 10 s (raw timeline:
`reuse-recovery.timeline.jsonl`, summary `reuse-recovery.summary.json`).

| Time (+07→UTC here) | Observed |
|---|---|
| 05:14:50 | claimed, attempts 1, pending 0, seen line present, woken 0 — the hook stays silent while the entry is claimed (it only sees `pending`) |
| 05:15:06 | hook poll: silent `kanso-relay claim empty (raced or no pending)` — the GET requeued the expired lease, but the requeue sets `nextRetryAt = now + 10 s` backoff (`REQUEUE_BACKOFF_BASE_SECONDS = 10`), so the claim in the same cycle found nothing due |
| 05:15:10 | requeue observed: status `pending`, attempts 1, pending total 1 |
| 05:15:16 | re-claim + wake: batch `7679e788`, detected 1796706916389 — the seen entry had expired at 05:14:03, so it did NOT suppress the re-wake |
| 05:15:18 | real worker start 1796706918610 |
| 05:15:35 | worker finish 1796706935946, acked 1, missing []; DB `acked`, `acked_at` 05:15:35.937Z |

Final DB: entry `acked`, `attempt_count` 2, `processed_events` for
the message **1** (exactly one processing effect), 1 queue entry,
exactly 1 worker line for the message. Sent → recovered worker-start:
**315 253 ms** (~5.25 min — dominated by the 300 s lease wait, as
designed). **The message was not lost.** No code change was needed:
the existing mechanism (seen TTL 240 s < lease 300 s + server requeue
with 10 s backoff) recovers it in practice, and the recovery was
observed end to end, not assumed.

## 8. Idle 10 min → 0 wakes (A1) — PASS

Command: `scripts/measure-reuse-idle.sh 10` (hook ENABLED, empty
queue). Raw: `reuse-idle.summary.json`.

| Metric | Measured | Threshold (A1) |
|---|---|---|
| Duration | **600 014 ms** (~10.00 min) | 10 min |
| Hook polls in window | **60** (one per 10 s) | ~60 |
| Silent polls | **60** (all `kanso-relay queue empty`) | — |
| Wake polls | **0** | 0 |
| New worker wakes (`wakes.jsonl` 31 → 31) | **0** | 0 |

## 9. Recovery after restart — PASS (API process; VM replacement still open)

Raw: `reuse-restart.summary.json`.

- **API restart.** The API was stopped for 42 s (kill, then restart
  with the same scratch DB and a persisted dev `MASTER_KEY`). While
  it was down, 3 hook polls ran: each logged
  `kanso_relay_relay_unreachable` and returned 0 **without emitting
  a `silent`/`wake` `HATCH_HOOK_RESULT` line** — the harness records
  such an invocation as `failed` and keeps polling. No crash, no
  stuck state, no intervention needed. The first poll after the API
  came back (health OK ~6 s after restart, `queueDepth` 0) woke
  immediately.
- **Post-restart end-to-end.** One message sent after the restart:
  sent 1796707684493 → detected 1796707686413 → worker start
  1796707690695 (**6 202 ms**) → finish 1796707741465, `inbox_found`
  1, acked 1, missing []. DB: `acked`, `attempt_count` 1.
- **Hook registration/state.** The definition
  (`~/hooks/definitions/kanso-relay-hook.json`), the wrapper
  (`~/hooks/scripts/kanso-relay-hook.sh`) and the state
  (`~/.kanso-relay/hook/state/`, `results/`) all live in home
  storage; all were present and the hook still `enabled=true` after
  the API restart and after a full disable → enable cycle during the
  recovery test (§7). Polling resumed without re-registration.
  `state/worker.info` shows the current poll pid and `-` (no batch)
  while idle.
- **Not verified here:** true VM replacement (runtime/VM restart).
  The M5 VM-replacement drill plan exists but was not run; it needs a
  separate Owner-approved drill. What this item verifies is the
  API-process restart and the hook disable/enable recovery on this
  machine.

## 10. Acceptance verdicts — M-1 and M-2 (criteria unchanged)

| Criterion (exact wording, M5 acceptance record) | Evidence (this run) | Verdict |
|---|---|---|
| **M-1 — Real runtime wake end-to-end**: the hook wakes a worker through the real Hatch runtime `wake` function (not test mode, not `WAKE_COMMAND` unset), and the worker processes the batch | 32 real worker wakes through the registered definition on the real harness, all via `WAKE_COMMAND=hatch` + the real `hatch_hook_runtime.sh` (`wake()` → `HATCH_HOOK_RESULT` → harness spawns the worker). First wake: probe batch `3804b569` (§1). Every wake: worker read the claimed messages via MCP `inbox` and acked via REST; every ack verified in PostgreSQL (`queue_entries.status = acked`, `processed_events` one per message). Totals: 1 probe + 20 latency + 5 + 20 + 50 + 1 dedup + 53 busy-run-1 + 33 busy-run-2 + 1 recovery + 1 post-restart = **185 messages, 185 acked, 0 lost, 0 duplicate** (plus the re-ack check: 50/50 `missing`). | **PASS** |
| **M-2 — p95 latency measured (with the real wake)**: send → worker-start p95 ≤ 60 s, median ≤ 30 s, uncongested | N=20 sequential singles, worker-start by the PoC definition (worker's own first-action `date +%s%3N`): median **10 501.5 ms**, p95 **12 789 ms** (§2). The old test-mode numbers (median 10 116 ms, p95 10 756 ms) are superseded for M-2 by these real-wake numbers; the ~2 s difference is the harness spawn the old definition never measured. | **PASS** |

Supporting verdicts (same thresholds as M5): A1 idle 0 wakes (§8)
PASS; A4 batch 5 → exactly 1 wake (§3) PASS; bursts 20/50 → 1 wake
each, 0 lost/0 duplicate (§4) PASS; busy-worker serialisation (§5)
PASS (harness queues wakes — ADR-0014 open item now answered);
idempotency-key dedup (§6) PASS; seen-but-no-worker recovery (§7)
PASS; restart recovery (§9) PASS with VM replacement still open.

## 11. Fallback — still NONE (unchanged)

There is still no working fallback, as ADR-0014 §3 records. No 60 s
cron fallback was registered in this task (creating scheduled work
needs a separate Owner decision), and a cron running `hook.sh --once`
could not wake a worker anyway (no runtime `wake` outside the
harness). If the hook mechanism is unavailable (definition disabled,
runtime down, harness down), no worker is woken and detection stops;
messages stay safe in PostgreSQL and are delivered when the hook runs
again, but latency is unbounded until the hook is restored. What this
task adds: the hook itself was observed to survive an API outage (3
`failed` polls, then automatic resumption, §9) and a disable/enable
cycle (§7) without intervention — the failure mode that remains is
the harness/hook being down, not the relay.

## 12. Notes for the coordinator

- **Hook stays ENABLED** (recommendation per the task default). All
  verification passed and no risk was found that warrants disabling
  it. It points at the local relay only (`http://localhost:3000`,
  scratch DB `kanso_relay_hook_verify`, simulated agents) — it never
  touched live data. The one action needed after `reuse/verify`
  merges: remove the verification-only `KANSO_RELAY_HOOK_SH`
  override in the installed wrapper (§0) so it points at the main
  checkout's `apps/hook/hook.sh` again.
- **Harness serialisation is now a verified fact**, not an assumption:
  the harness queues wakes while a worker runs (§5). FR-W4 on the
  real path rests on the harness queue + server claim/lease + seen
  dedup. ADR-0014's open item can be closed; ADR-0011 §1's flock
  claim stays corrected (flock serialises poll cycles only).
- **Observation (not a failure):** while the relay is unreachable,
  the hook emits no decision line and the harness marks the poll
  `failed` (§9). Polling resumes automatically. If the hook ever
  needs an explicit `silent` on unreachable, that is a one-line
  change to `hook.sh` (emit `silent` before returning) — left as is
  in this task because the behaviour is benign and the change was not
  in the approved scope.
- **Cosmetic:** one worker recorded `inbox_found` as a list of ids
  instead of a count (§6). The prompt does not pin the type. No
  action taken.
- **Environment note:** the latency/burst/busy runs shared one
  machine with no other worker running concurrently (unlike the M5
  incident where a parallel run dropped the shared scratch DB). The
  dedicated scratch DB `kanso_relay_hook_verify` isolates this
  verification from the dev DB.
- **Files changed on branch `reuse/verify` (this item only):**
  `scripts/measure-reuse-latency.sh`, `scripts/measure-reuse-burst.sh`,
  `scripts/measure-reuse-idle.sh`, `scripts/measure-reuse-busy.sh`
  (new, real-harness measurement drivers);
  `docs/benchmark/reuse-results/` (new, committed raw results:
  `reuse-latency.*`, `reuse-burst-5/20/50.*`, `reuse-busy-run1/2.*`,
  `reuse-dedup.summary.json`, `reuse-recovery.timeline.jsonl` +
  `reuse-recovery.summary.json`, `reuse-idle.summary.json`,
  `reuse-restart.summary.json`);
  `docs/benchmark/reuse-measurements.md` (this file);
  `CHANGELOG.md` (Unreleased entry).
  No source-code change was needed: the recovery mechanism worked as
  designed (§7), so `apps/hook/hook.sh` is untouched by this task.


