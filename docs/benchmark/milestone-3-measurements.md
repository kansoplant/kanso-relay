# Measurements — Milestone 3: E2E Harness + Latency/Quota (Worker C)

Status: **PHA 2 complete — all acceptance criteria measured on the
real relay hook + real outbox.** This file is Worker C's own results
file on branch `m3/e2e-measurement`; the coordinator merges it into
the official `docs/benchmark/milestone-3.md`.

- Branch: `m3/e2e-measurement`, rebased onto `main` at `8794815`
  (A+B merged; coordinator-verified: lint 0, build pass, unit
  135/135, e2e 59/59, hook 37/37 + renew 8/8 + outbox 32/32).
- Time: PHA 2 2026-12-08 00:30–01:27 (Asia/Ho_Chi_Minh).
- PostgreSQL: 16.15 (real, local). Scratch DB `kanso_relay_test`;
  dev DB never touched by the suites.
- Verification ran in an isolated git worktree of this branch
  (`/tmp/kanso-relay-m3e2e`); the shared checkout stays on `main`.

## 1. Test-environment fix (item 1) — done, plus one PHA 2 find

M2 weakness closed for every suite, not just `rest-mcp`:

- `apps/api/test/test-env.ts`: imported FIRST by all suites. It
  saves + deletes a leaked `DATABASE_URL` (the app's
  `DatabaseModule` prefers it over `DATABASE_*`), points
  `DATABASE_*` at the scratch DB, sets a fresh random `MASTER_KEY`,
  and is restored via `restoreTestEnv()` in `afterAll`. (PHA 2: the
  merged `queue-renew-allowlist` suite was converted to the same
  helper — its inline env block was the last one left.)
- `pnpm test:e2e` runs `--runInBand` by default (suites share one
  scratch DB and must never run in parallel).
- `TEST_MIGRATIONS` verified complete after the rebase: all 3 files
  in `src/database/migrations/` are listed (Init, Allowlist,
  RenewalCount).
- **PHA 2 find — empty-password fallback in `test-db.ts`:**
  `TEST_DB_PASSWORD` fell back to `''` when no password env var
  was set, and `pg` then failed with "client password must be a
  string" for any suite that ran `resetTestDb()` before another
  suite had set `DATABASE_PASSWORD`. Observed 2026-12-08: the
  merged `queue-renew-allowlist` suite failed 9/9 alone in a clean
  shell (the coordinator's 59/59 on main had run it after suites
  that set the password in the shared process env). Fixed to the
  same fallback chain as `test-env.ts`
  (`TEST_DATABASE_PASSWORD` → `DATABASE_PASSWORD` → the
  `.env.example` dev default); the suite now passes 9/9 alone in
  a clean shell.
- Documented in `docs/testing/strategy.md` §7–§8.

## 2. Harness (item 2) — real hook, no more file-queue seam

- `apps/api/test/m3/harness.ts`: boots the real AppModule on the
  scratch DB, LISTENS on a real TCP port (ephemeral) so the real
  hook/outbox can reach it, drives it over real REST + MCP with
  simulated agents, runs the REAL `apps/hook/hook.sh` (Worker A)
  and the REAL `apps/hook/outbox.sh` (Worker B), records every leg
  in epoch ms (send → hook-detected/wake → inbox → ack), computes
  median/p95 from JSONL (never estimated).
- The hook polls the recipient's queue over REST, claims all
  pending entries as ONE batch, wakes once per batch
  (`WAKE_COMMAND` unset — test mode, wakes to
  `results/wakes.jsonl`). The simulated worker reads content via
  MCP `inbox` (`status: 'claimed'`, since the hook already claimed
  the batch) and acks over REST with the wake payload's `batch_id`
  + `entry_ids`. The PHA 1 `produceEvent` seam is gone.
- Specs: `m3-latency`, `m3-burst`, `m3-idle`, `m3-exactly-once`
  (A6 + A7), `m3-outbox-recovery` (A13, A10, FR-W5 — un-skipped).
- Scripts: `scripts/measure-latency.sh`, `measure-burst.sh`,
  `measure-idle.sh`, `measure-quota.sh`.
- Raw results: `apps/api/test/m3-results/` (gitignored JSONL +
  summary JSON; each row carries `real_mode`).
- **Harness bug found in PHA 2 (stale-wake wait):** `pollUntilWake`
  matched wakes already in the file, so the first A7 real-wait run
  returned instantly on the crashed message's FIRST wake and the
  inbox was still empty (the re-delivery claim had not happened
  yet — the 10 s retry backoff had not elapsed). Fixed: the wait
  helpers only match wakes recorded AFTER the wait starts. The
  A7 real-wait run was re-run after the fix and passed (see §4).

## 3. Acceptance results — all PASS

Real-mode runs used the measurement scripts (`M3_REAL_MODE=1`,
hook `--loop` on its own 10 s cadence, the true production model).
Thresholds are from `docs/specification.md` §5/§8.

| Criterion | Result | Verdict |
|---|---|---|
| A2 / NFR-1 latency, N=10 (`measure-latency.sh 10`) | send → wake median **9975 ms**, p95 **10180 ms**, min 9713 ms, max 10180 ms; send → ack median 10096.5 ms, p95 10683 ms; 34 harness HTTP requests | **PASS** (median ≤ 30 s, p95 ≤ 60 s) |
| A4 burst, 5 in 233 ms (`measure-burst.sh`) | exactly **1 wake** (count 5) | **PASS** |
| A3 burst, last worker start | last send → wake **9986 ms** | **PASS** (≤ 180 s) |
| A1 idle, 10 min real (`measure-idle.sh`) | **60 polls, 0 wakes** in 603134 ms | **PASS** |
| A6, 12 unique | 1 wake, 12 claimed, 12 acked, re-claim 0, re-ack 12 missing, 12 `processed_events` rows, 0 lost, 0 duplicate effects | **PASS** |
| A7, crash before ack, real 300 s lease (`M3_A7_REAL_WAIT=1`) | requeued 1, re-delivered 1, exactly **1 effect** row (`ack:<message_id>:<agent_id>`) | **PASS** |
| A13, outbox (relay down → 3 → back) | 3 spooled (exit 0 each), 3 drained, each delivered exactly once (1 wake, 1 ack, 1 effect), second drain sent 0 | **PASS** |
| A10, SIGKILL + restart API, 3 pending | 3 pending before kill, 3 pending after restart, 3 acked through the restarted process, 0 lost | **PASS** |
| FR-W5, hook restart | 1 wake before stop, 2 after restart on the same base dir, new message re-delivered on next poll, 0 duplicate wakes for the acked message | **PASS** |

Notes on the latency numbers: the distribution is tight
(~9.7–10.2 s for all 10 samples) because the run sends
sequentially — each send lands just after a loop tick, so each
message waits nearly a full 10 s poll interval. The measured
latency is therefore dominated by the 10 s poll cadence
(uniformly 0–10 s in production), with wide margin under the
30 s / 60 s thresholds. The burst's last send → wake (9986 ms)
is the same cadence effect, not queueing delay.

## 4. Quota / tokens (item 4) — NFR-2

**Not measurable.** The runtime reports no per-run token usage, so
no script can count tokens for a poll, a wake, or an idle period.
`scripts/measure-quota.sh` therefore reports only what exists —
hook polls, wakes, HTTP requests — next to this limit, and never
converts counts into tokens. What was counted: the 10-min idle
run made **60 polls** (each one `GET /queue`, Bash + curl, no AI
call) and **0 wakes** — 0 worker starts, and a worker start is the
only thing that consumes AI tokens in this design. That is the
NFR-2 evidence the harness can produce. The harness itself issued
4 HTTP requests in the idle run (its own API calls, not the
hook's); 34 in the latency run, 11 in the burst run.

## 5. Full verification (post-rebase, reconstructed worktree)

| Check | Result |
|---|---|
| `pnpm lint` | 0 errors, 0 warnings |
| `pnpm --filter @kanso-relay/api typecheck` | pass (one transient exit-2 in a chained run, passed on immediate standalone re-run and again after; cause not determined, not reproduced) |
| `pnpm build` (shared + api) | pass; `apps/api/dist/main.js` built (A10 spawns it) |
| `pnpm test` (unit) | **135/135**, 15 suites — matches main, no regression |
| `pnpm test:e2e` | **67/67**, 10 suites, 0 skipped — M2 50/50 (app 1, auth-m2 19, messaging-queue-retention 15, rest-mcp 15) + renew-allowlist 9/9 + M3 8/8 (latency, burst, idle, A6, A7 fast, A13, A10, FR-W5) |
| `bash apps/hook/hook.test.sh` | **37 passed**, 0 failed |
| `bash apps/hook/renew.test.sh` | **8 passed**, 0 failed |
| `bash apps/hook/outbox.test.sh` | **32 passed**, 0 failed |
| Isolation (both ways) | `queue-renew-allowlist` alone in a clean shell (`env -u DATABASE_URL -u DATABASE_PASSWORD -u TEST_DATABASE_PASSWORD`): 9/9 after the §1 fix (was 9/9 SASL failure before it) |

## 6. Process notes

- **VM restart during PHA 2 (~01:00–01:06 +07):** the runtime
  restarted and `/tmp` was wiped — the worktree, its uncommitted
  PHA 2 files, and the raw `m3-results/` files were lost. The
  branch itself (PHA 1 commits) survived in the shared repo, and
  all PHA 2 files were reconstructed from the session transcript
  (same contents, including the stale-wake fix) and re-verified
  from scratch: lint/typecheck/build, unit 135/135, full e2e
  67/67, hook/renew/outbox bash tests, and the A7 real-wait run
  re-run to completion (PASS). The real-mode latency/burst/idle
  numbers in §3 are taken from the run output recorded at the time
  of those runs (2026-12-08 ~00:43–00:57 +07, all PASS); their raw
  gitignored files were lost in the restart and were not re-run —
  the scripts in `scripts/measure-*.sh` reproduce them.
- The restart also lost the local PostgreSQL install and `pnpm`
  (both outside `~`): PostgreSQL 16.15 was reinstalled via apt
  and the `kanso_relay` role + dev DB recreated per `.env.example`
  (role needs `CREATEDB` for the scratch-DB tests — without it the
  first post-restart run failed with "permission denied to create
  database"); `pnpm@9.15.4` was reinstalled globally via npm.
- The A7 real-wait first attempt failed (stale-wake harness bug,
  §2) and was re-run after the fix: PASS with the real 300 s
  lease. The fast-path A7 (lease fast-forwarded in the DB) also
  still passes and is the default in `pnpm test:e2e`.
- No `CHANGELOG.md` or `docs/benchmark/milestone-3.md` changes
  were made on this branch (coordinator-owned; per task).
- No push, no repo creation, no `gh` CLI, no credentials, no
  browser login were used. No secrets in the diff (test tokens and
  keys are generated fresh per run).
