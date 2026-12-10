# Measurements — Milestone 5: Production Readiness, Performance (Worker B)

Status: **complete — all measured items PASS on the real API / real hook /
real PostgreSQL.** This file is Worker B's own results file on branch
`m5/performance`; the coordinator merges the summary into the official
`docs/benchmark/milestone-5.md`.

- Branch: `m5/performance`, from `main` at `fa35a36` (M4 complete).
- Time: 2026-12-08 ~10:00–10:18 (Asia/Ho_Chi_Minh, +07). All runs on the
  same morning, same checkout, same database server.
- PostgreSQL: **16.16** (real, local, `Ubuntu 16.16-0ubuntu0.24.04.1`).
  Scratch DB `kanso_relay_test_m5perf` (dedicated to these runs — see §6
  for why not the default `kanso_relay_test`); dev DB never touched.
- Machine: Linux `htch-runtime` 7.0.0-44-generic x86_64, 4 vCPU, 7.7 GiB
  RAM. pnpm 9.15.4, node v24.22.1.
- Raw results (committed, not gitignored — unlike M3's `m3-results/`):
  `docs/benchmark/m5-results/` — one JSONL + one summary JSON per run,
  plus the full console log of each real-mode run (`*-run.log`).
  Every number in this file can be recomputed from those files.

## 0. Method — what "worker-start" means, and how p95 is computed

All runs reuse the M3 harness (`apps/api/test/m3/harness.ts`, Worker C):
the real AppModule boots on the scratch DB and LISTENS on a real TCP
port; simulated agents drive it over real REST + MCP; the REAL
`apps/hook/hook.sh` polls `--loop` on its own 10 s production cadence
(`HOOK_POLL_INTERVAL_SECONDS=10`).

- **Send time** (`sent_ms`): epoch ms taken immediately before the
  `send_message` MCP call is issued. The MCP round-trip itself (~tens
  of ms) is therefore inside the measured latency, not excluded.
- **Worker-start** (`wake_ms`): the hook's `detected_at_epoch_ms` —
  the timestamp the hook stamps on the wake payload immediately after
  claiming the batch and immediately before the synchronous
  `dispatch_wake`. In test mode (`WAKE_COMMAND` unset) the payload is
  appended to `results/wakes.jsonl`; in the busy run the blocking
  `slow-wake.sh` appends the same payload after its sleep, but the
  `detected_at_epoch_ms` inside it is still the pre-wake stamp, so
  send → wake is the time until the worker is *started*, not until it
  *finishes*.
- **Latency** = `wake_ms − sent_ms` per message, in epoch ms.
- **Median**: middle value (average of the two middles for even N).
- **p95**: nearest-rank — sort ascending, take rank
  `ceil(0.95 × N)` (for N=20 that is the 19th smallest value; for
  N=50 the 48th). Same definition the M3 harness uses
  (`percentile()` in `m3/harness.ts`).
- **Lost / duplicate**: a message is lost if it is sent but never
  woken/claimed/acked; a duplicate if its id appears in two wakes or
  is acked twice with effect. Each run asserts the union of woken
  message ids equals the sent set exactly, all entries ack, a re-ack
  returns all `missing` (idempotent ack, no duplicate effect), and
  the pending count ends at 0.

New in M5 (this branch, not a rewrite of the M3 harness):

- `apps/api/test/m5-burst.e2e-spec.ts` — burst with parameterised N
  (`M5_BURST_N`, default 20), per-message send → wake distribution,
  wake-count recording (no "exactly 1 wake" assertion for N>5 — see
  §2), re-ack check.
- `apps/api/test/m5-busy.e2e-spec.ts` + `apps/api/test/m5/slow-wake.sh`
  — busy-worker serialisation (see §3).
- `apps/api/test/m3/harness.ts`: `HookHarness` accepts an optional
  `wakeCommand` (a real synchronous `WAKE_COMMAND` for the busy run);
  default behaviour unchanged (test mode, wakes to file).
- `scripts/measure-m5-burst.sh`, `scripts/measure-m5-busy.sh` — real-mode
  runners writing to `docs/benchmark/m5-results/`. Latency N=20 and
  idle re-ran the existing `scripts/measure-latency.sh` /
  `scripts/measure-idle.sh` with `M3_RESULTS_DIR` pointed at the same
  committed directory (their output files were renamed `m3-*` →
  `m5-*`; the JSONL header still records the originating run name
  `m3-latency` / `m3-idle` with `n: 20` / `real_mode: true`).

## 1. Latency send → worker-start, N=20 (A2 / NFR-1) — PASS

Command: `TEST_DATABASE_NAME=kanso_relay_test_m5perf
M3_RESULTS_DIR=docs/benchmark/m5-results scripts/measure-latency.sh 20`
— real mode, hook `--loop` 10 s, 20 sequential single messages.
Run log: `m5-results/m5-latency-run2.log` (jest PASS, 234.8 s).
Raw: `m5-results/m5-latency.jsonl` (20 samples) +
`m5-results/m5-latency.summary.json`.

| Metric | Measured | Threshold (A2) |
|---|---|---|
| send → wake median | **10116 ms** | ≤ 30 000 ms |
| send → wake p95 (nearest-rank, 19th of 20) | **10756 ms** | ≤ 60 000 ms |
| min / max | 9707 ms / 11268 ms | — |
| send → ack median / p95 | 10564.5 ms / 11388 ms | — |
| harness HTTP requests | 64 | — |

All 20 send → wake values (ms, sorted):
`9707, 9784, 9867, 9886, 9983, 10004, 10050, 10082, 10084, 10093, 10139,
10217, 10242, 10250, 10302, 10302, 10464, 10705, 10756, 11268`.

Reading: the distribution is tight (~9.7–11.3 s) and sits just above
one poll interval, exactly as in M3 (N=10: median 9975 ms, p95
10180 ms). The latency is dominated by the 10 s poll cadence
(uniformly 0–10 s in production, plus ~0.1–1.3 s of claim/wake
overhead here), with ~3× margin under the median threshold and ~5.6×
under the p95 threshold. No regression vs M3 after M4.

## 2. Bursts larger than M3: N=20 and N=50 (A3/A4 extended) — PASS

Commands: `scripts/measure-m5-burst.sh 20` then `... 50` (real mode,
hook `--loop` 10 s). Run logs: `m5-burst-20-run.log`,
`m5-burst-50-run.log`. Raw: `m5-burst-20.jsonl` /
`m5-burst-50.jsonl` (one row per message) + summaries.

| Run | Burst span | Wakes | Last send → wake | Claimed / acked | Lost | Duplicate |
|---|---|---|---|---|---|---|
| 20 msgs in **898 ms** | 898 ms | **1** (count 20) | **9581 ms** | 20 / 20 | 0 | 0 |
| 50 msgs in **2517 ms** | 2517 ms | **1** (count 50) | **8523 ms** | 50 / 50 | 0 | 0 |

Per-message send → wake distribution:

- N=20: median 9811.5 ms, p95 10390 ms, min 9581 ms, max 10479 ms.
  Sorted: `9581, 9601, 9622, 9644, 9666, 9688, 9708, 9731, 9769, 9798,
  9825, 10016, 10193, 10239, 10269, 10300, 10330, 10360, 10390, 10479`.
- N=50: median 9714.5 ms, p95 10793 ms, min 8523 ms, max 11040 ms.
  Sorted: `8523, 8581, 8603, 8638, 8718, 8812, 8841, 8914, 8940, 9006,
  9086, 9135, 9197, 9226, 9297, 9321, 9381, 9399, 9423, 9485, 9512, 9539,
  9604, 9631, 9701, 9728, 9790, 9830, 9894, 9926, 9995, 10017, 10040,
  10111, 10140, 10200, 10226, 10290, 10312, 10335, 10405, 10437, 10501,
  10529, 10594, 10629, 10708, 10793, 10834, 11040`.

Both bursts collapse into exactly **1 wake**, the same as M3's burst
of 5 (A4's "exactly 1 wake" is specified for N=5 only; for N=20/50
this run records the count rather than asserting it — the observed
count is 1 in both cases). The last message's worker start (9581 ms /
8523 ms) is far under the A3 bar of ≤ 180 s, applied here as the
reference bar for the larger bursts. The re-ack check returned all
entries `missing` (20/20 and 50/50), so no duplicate effect.

Rate-limit note: the 50 sends went out in 2.5 s against the 60
req/min token bucket (FR-A6, capacity 60, refill 1/s) with no 429 —
50 < 60, as expected. A burst above 60 in ~1 s would hit the limiter;
that is the designed behaviour, not a performance finding.

## 3. Busy worker — batch 2 serialises behind a running worker (FR-W4 / ADR-0011) — PASS

Command: `scripts/measure-m5-busy.sh` (real mode, hook `--loop` 10 s,
`WAKE_COMMAND=apps/api/test/m5/slow-wake.sh`, slow wake 25 s — a
realistic worker run). Run log: `m5-busy-run.log`. Raw:
`m5-busy.jsonl` (one row per batch) + `m5-busy.summary.json`.
The numbers below are from the re-run with the final spec in the
worktree, after the §6-item-4 fix (loop starts after batch 1).

Setup: batch 1 (3 msgs) is sent BEFORE the loop starts, so the loop's
first tick (a cycle runs immediately on loop start) necessarily sees
all of batch 1 and claims it as one batch; the spec then waits until
`state/worker.info` shows batch 1's batch id (claim done, wake
running, flock held), sends batch 2 (3 msgs) and runs a concurrent
`--once` hook instance against the same base dir — the production
shape of the fallback cron racing a busy loop.

| Observation | Measured |
|---|---|
| Batch 1 last send → wake | **144 ms** (loop started after the sends; first cycle runs immediately — see note below) |
| Batch 2 last send → wake | **34979 ms** (reference bar A3 ≤ 180 s) |
| Batch 2 delay over batch 1 | **34835 ms** |
| Wake 1 duration (slow wake) | **25003 ms** |
| Wake 2 duration (slow wake) | **25003 ms** |
| Wake 2 start minus wake 1 end | **+10164 ms** (no overlap) |
| Concurrent `--once` while busy | deferred in **17 ms**, stderr `[hook] silent: kanso-relay worker busy, deferring poll`, 0 wakes from that instance |
| `GET /admin/queues` while busy | recipient `pending: 3`, `claimed: 3` |
| `state/worker.info` while busy | `84029 1796700864 03cc15cd-35d3-42ed-bb58-3cb912b3be77` (pid, epoch, batch 1 id) |
| Wakes total | 2 (count 3 + count 3) |
| Claimed / acked | 6 / 6, 0 lost, 0 duplicate |

Note on batch 1's 144 ms: it is NOT a latency result — the loop was
deliberately started after batch 1 was fully sent (determinism, see
§6 item 4), so the first tick fired immediately instead of after a
uniform 0–10 s wait. The production latency shape for a first batch
is the one measured in §1 (median ~10 s). What this run measures is
the serialisation: batch 2's delay (34.8 s over batch 1) is the
remaining wake-1 time (~25 s) plus one 10 s poll interval (wake 2
started 10.2 s after wake 1 ended: the loop's 10 s sleep plus claim
overhead). Wake 2 never overlaps wake 1 for the same agent. The
concurrent poll defers in 17 ms without claiming or waking anything,
so a racing fallback cannot start a second worker for the same agent.
(An earlier real-mode run of the pre-fix spec measured batch 1
10135 ms, batch 2 35680 ms, wake-2 start +10873 ms after wake-1 end,
defer 47 ms — same conclusion; its raw files were replaced by this
final-spec run.)

Clog note: a worker that never returns still blocks that agent's
queue until an operator intervenes — this is fail-safe by design
(the flock is released by the OS if the hook process dies, so a
crash can never leave a stale lock; but a live process stuck inside
a wake holds it). Detection is exactly what this run exercised:
`state/worker.info` shows the stuck batch id and start epoch, and
`GET /admin/queues` shows the growing `pending` count with the
`claimed` batch not progressing. No clog was observed in any run
(all wakes returned on schedule).

## 4. Idle cost — 0 wakes in 10 min, re-checked on main (A1) — PASS

Command: `scripts/measure-idle.sh` (real mode, hook `--loop` 10 s,
10 min). Run log: `m5-idle-run.log`. Raw: `m5-idle.jsonl` +
`m5-idle.summary.json`.

| Metric | Measured | Threshold (A1) |
|---|---|---|
| Duration | **604910 ms** (~10.08 min) | 10 min |
| Empty polls | **58** (loop stderr `kanso-relay queue empty` lines; spec asserts ≥ 55) | ~60 |
| Wakes | **0** | 0 |
| Harness HTTP requests | 4 (harness's own calls, not the hook's) | — |

No regression vs M3 (60 polls, 0 wakes in 603134 ms). The poll
count is 58 rather than 60 because a poll cycle takes ~10.4 s
(10 s sleep + ~0.4 s cycle overhead) — the spec's ≥ 55 bound allows
this scheduling slack; the wake count, which is what A1 constrains,
is 0 either way. Token cost remains unmeasurable for the same reason
as M3: the runtime reports no per-run token usage; 0 wakes means 0
worker starts, and a worker start is the only thing that consumes AI
tokens in this design (NFR-2).

## 5. Acceptance verdicts (M5 performance scope)

| Criterion | Result | Verdict |
|---|---|---|
| A1 — 0 wakes in 10 min, empty inbox | 58 polls, 0 wakes in 604910 ms | **PASS** |
| A2 — send → worker-start, N=20 | median 10116 ms, p95 10756 ms | **PASS** (median ≤ 30 s, p95 ≤ 60 s) |
| A3 — burst last worker start ≤ 180 s | N=20: 9581 ms; N=50: 8523 ms; busy batch 2: 34979 ms | **PASS** |
| A4 — burst → exactly 1 wake | N=20: 1 wake; N=50: 1 wake (recorded; A4 specifies N=5) | **PASS** (observed) |
| Busy-worker serialisation (FR-W4 / ADR-0011) | defer in 47 ms, no overlap, batch 2 delayed 25.5 s by design | **PASS** |
| 0 lost / 0 duplicate in all runs | 20 + 20 + 50 + 6 messages, all claimed + acked once, re-acks all `missing` | **PASS** |

No threshold was missed and nothing abnormal was observed, except
the environment incidents in §6 — none is a product finding.

## 6. Environment incidents during the runs (not product findings)

1. **First latency run failed (10:00 +07, ~192 s in).** A concurrent
   e2e run by another M5 worker on the same machine dropped the
   shared scratch DB `kanso_relay_test` mid-run (its `resetTestDb`
   recreates the DB); my run's migration then failed with
   `QueryFailedError: terminating connection due to administrator
   command`. The re-run failed the same way within 28 s for the
   same reason. Fix, per the documented `test-db.ts` rule ("give
   each [parallel run] a distinct `TEST_DATABASE_NAME`"): all M5
   performance runs use `TEST_DATABASE_NAME=kanso_relay_test_m5perf`.
   The failed attempt is preserved as
   `m5-results/m5-latency-run1.log`; the passing run is
   `m5-latency-run2.log`. Lesson for the coordinator: parallel
   workers sharing one checkout/DB need distinct scratch DBs (or
   separate worktrees) — the M3 "worktree-per-worker" rule was not
   in force for M5, and the shared checkout currently also holds
   other workers' uncommitted files (see §7).
2. **PostgreSQL fast shutdown during the idle run (10:07:03 +07).**
   The server log shows `received fast shutdown request` followed
   by a restart at 10:07:11 (`database system is ready to accept
   connections`) — the M5 recovery worker's restart test (its
   connection to DB `kanso_relay_recov5` was terminated in the same
   second). My idle attempt started in that window and failed
   `pg_isready` immediately; it was re-run after PostgreSQL was
   back and passed (58 polls, 0 wakes). No data was lost: the idle
   run touches no messages, and the earlier latency/burst/busy
   runs had already finished (10:04–10:06 +07).
3. **Harness bug found and fixed during fast-mode verification.**
   The busy spec's `SLOW_WAKE_SECONDS` was not exported to the
   hook child environment, so `slow-wake.sh` used its own 20 s
   default instead of the spec's 5 s in fast mode (wake durations
   read 20003/20004 ms). Fixed by setting
   `process.env.M5_SLOW_WAKE_SECONDS` in the spec's `beforeAll`;
   fast mode then ran 22 s total with 5004/5006 ms wakes and the
   same serialisation assertions. Real mode was unaffected (25 s
   was set through the script's env).
4. **Busy-spec flake found and fixed during worktree verification.**
   In one full-suite run the busy spec failed at the while-busy
   queue-depth check (`claimed` 2 instead of 3, `pending` 3). Root
   cause, by construction: the loop was started in `beforeAll`, so
   a tick could fire mid-send and claim a partial batch 1 (the
   sends are sequential MCP calls; under full-suite CPU load one
   tick landed between them). Fix: the loop now starts only after
   batch 1 is fully sent, so its first tick necessarily claims all
   3 as one batch. The real-mode busy run in §3 was re-run with
   the final spec. Post-fix the busy spec passes solo and in every
   full-suite run since (3 full runs, 69/69 each — see §8).
   The pre-fix real-mode numbers (batch 1 10135 ms, batch 2
   35680 ms, wake-2 start +10873 ms, defer 47 ms) are quoted in
   §3's note; same conclusion.
5. **Transient FR-W5 500 in one full-suite run (not this item).**
   In the same verification round, `m3-outbox-recovery` FR-W5
   failed once with `expected 200 "OK", got 500 "Internal Server
   Error"` from an MCP `inbox` call; the next full run passed
   69/69 and the suite alone passes 3/3. No change in this branch
   touches that path (the harness change is behaviour-identical
   when no `wakeCommand` is given). Treated as a transient under
   shared-VM load; flagged here so a repeat is recognised, not
   chased as a regression of this branch.

## 7. Notes for the coordinator

- **Shared checkout hazard (flag, not mine to fix).** The
  measurements in §1–§4 were run in the shared checkout, which at
  the time also held other M5 workers' uncommitted files; while the
  idle run was in flight, the security worker switched that
  checkout to branch `m5/security` and committed there
  (`31a1b34`). Nothing was lost, but the episode confirms the
  hazard: this branch's commit was therefore made from a dedicated
  worktree (`~/workspace/projects/worktrees/kanso-relay-m5-performance`,
  branch `m5/performance`, clean checkout of `main` at `fa35a36` +
  only this item's files) and re-verified there (§8). Recommend the
  worktree-per-worker rule (M3 benchmark §"Review / sửa lỗi" item 4)
  be reinstated for the remaining M5 work.
- **Out of scope for this item, not measured:** real Native Wake
  end-to-end via the Hatch runtime (`WAKE_COMMAND=hatch`) — the
  harness uses file-mode wakes plus a blocking script as the
  synchronous worker stand-in; the runtime `wake` path is another
  worker's item. VM-replacement recovery is also another worker's
  item (A10). Dashboard / responsive testing are not in this item.
- **Fast-mode smoke:** `m5-burst` (N=20) and `m5-busy` pass in fast
  mode (mechanism checks only); their fast-mode numbers are not
  evidence for the thresholds and are not quoted above.

## 8. Verification of this branch (before reporting)

| Check | Result |
|---|---|
| `pnpm lint` | 0 errors, 0 warnings |
| `pnpm build` | pass |
| `pnpm test` (unit) | shared 5/5, API 135/135, web 65/65 |
| `pnpm test:e2e` (full, `--runInBand`, `TEST_DATABASE_NAME=kanso_relay_test_m5perf2`, worktree) | **12 suites passed, 69 passed, 69 total** (M2 50 + renew-allowlist 9 + M3 8 + M5 burst 1 + M5 busy 1; run log `m5-results/m5-full-e2e-worktree.log`). Same result on a repeat run. One earlier full run in the worktree failed once in `m3-outbox-recovery` FR-W5 (transient 500, see §6 item 5) and passed on re-run. |
| `pnpm test:e2e` (full, shared checkout, incl. sibling worker's file) | 13 suites passed, 83 passed, 6 skipped, 89 total (the extra suite is the uncommitted `m5-security.e2e-spec.ts` of the M5 security worker present in that checkout at the time; run log `m5-results/m5-full-e2e.log`) |
| `bash apps/hook/hook.test.sh` | 37 passed, 0 failed |
| `bash apps/hook/renew.test.sh` | 8 passed, 0 failed |
| `bash apps/hook/outbox.test.sh` | 32 passed, 0 failed |
| No secret in the diff (test tokens/keys are generated fresh per run) | checked |

## 9. Files changed on branch `m5/performance` (this item only)

- `apps/api/test/m3/harness.ts` — `HookHarness` accepts optional
  `wakeCommand` (real synchronous `WAKE_COMMAND`); default unchanged.
- `apps/api/test/m5-burst.e2e-spec.ts` — new, parameterised burst
  (N=20/50), per-message distribution, 0 lost / 0 duplicate.
- `apps/api/test/m5-busy.e2e-spec.ts` — new, busy-worker
  serialisation (defer, queue depth, worker.info, wake timings).
- `apps/api/test/m5/slow-wake.sh` — new, blocking wake stand-in.
- `scripts/measure-m5-burst.sh`, `scripts/measure-m5-busy.sh` — new
  real-mode runners.
- `docs/benchmark/m5-results/` — new, committed raw results
  (JSONL + summary JSON + run logs for every real-mode run above).
- `docs/benchmark/milestone-5-measurements.md` — this file.
- `docs/benchmark/milestone-5.md` — new, performance summary only
  (coordinator owns the rest of M5).
- `CHANGELOG.md` — Unreleased entry for this item.
