# Final Acceptance — Milestone 5: Production Readiness

Status: **FINAL — completed by the M5 coordinator, 2026-12-08 ~11:02 +07.**
This table is the single acceptance record for the 14 criteria in
`docs/specification.md` §8. No criterion was lowered to declare
completion; every result has test evidence
(`docs/testing/strategy.md`). **Update 2026-12-08 (WAKE-REUSE-2026-12-08, main `302eff1`, Hanah verified independently): M-1 and M-2 now PASS** — see §0 and §4. The original M5 verdict below is kept as history: **Verdict at M5 (2026-12-08 11:02): the MVP was NOT accepted as complete** — mandatory item M-1 (real runtime wake) FAILed and M-2 (p95 with the real wake) FAILed as specified; see §0. All 14 A-criteria pass. M-3 remains PASS (simulation) only; the real new-host run is still open. MVP acceptance: decided by the Owner on 2026-12-08 13:09 — conditional Functional Acceptance (see §5).

How to read the table:

- **Status `PASS (verified)`** — the evidence in the row was produced
  by a recorded test run named in the row.
- **Status `PASS (prior evidence)`** — measured in an earlier
  milestone; the M5 re-verification for that criterion is still
  pending (see the row).
- **Status `PENDING`** — waiting on another M5 worker; the coordinator
  fills the evidence in when that worker reports. A `PENDING` cell is
  not a pass.
- **Status `NOT VERIFIED`** — could not be checked in this environment;
  the row says how it must be checked instead.

## 0. Mandatory M3-conditional block — MVP is NOT complete without these

The Owner accepted M3 **conditionally** (2026-12-08 09:10) and
re-confirmed on 2026-12-08 09:55: the following three items are
**mandatory before MVP acceptance**. Do **not** declare the MVP
complete while any of them is not `PASS`. They cut across the A-table
below (real wake affects A2/A3/A4; VM-replacement recovery extends
A10; p95 is part of A2).

| # | Mandatory item | Evidence required | Status |
|---|---|---|---|
| M-1 | **Real runtime wake end-to-end** — the hook wakes a worker through the real Hatch runtime `wake` function (not test mode, not `WAKE_COMMAND` unset), and the worker processes the batch | **Corrected 2026-12-08 (ADR-0014): the evidence recorded here was wrong.** Worker C (recovery), 2026-12-08, driver `scripts/m5-recovery-verify.sh` scenario S1a, looked for a `wake` subcommand in the `hatch` binary (`hatch 0.1.0`, options only `-h/--help` and `-V/--version`) and for a file defining `wake` in the repo, and concluded no wake mechanism exists. That inference was wrong: the wake mechanism is the **harness stdout protocol** — the harness runs the registered hook script with `HATCH_HOOK_RUNTIME` pointing at `~/hooks/runtime/hatch_hook_runtime.sh`, whose `wake()` prints `HATCH_HOOK_RESULT:{"decision":"wake",...}` and exits at once; the harness reads the line and spawns the worker. The binary never had a wake path and never needed one; the runtime file existed all along (it is what the PoC hooks used). The operative, verified wake mechanism is therefore hook poll 10 s through the registered definition — **not** hook poll + cron fallback 60 s: no such cron was ever registered, and a cron running `hook.sh --once` could not wake a worker anyway (`docs/deployment/hook.md` §5). **Status at M5 stayed FAIL (verified), with the correct reason: no end-to-end real wake had been demonstrated, because no hook definition was registered at the time** — the full chain (message sent → hook detects → real worker woken → reads via MCP inbox → ack) has never run. The reuse work (task WAKE-REUSE-2026-12-08, branch `reuse/native-hook`) registers the definition (starts DISABLED, dry-run first) and verifies the chain end to end. **Re-verified 2026-12-08 (WAKE-REUSE-2026-12-08, main `302eff1`, Hanah verified independently): the verification has now passed.** 32 real worker wakes through the registered definition on the real harness (first wake: probe batch `3804b569`); every wake: the worker read the claimed messages via MCP `inbox` and acked via REST, each ack verified in PostgreSQL (`queue_entries.status = acked`, `processed_events` one per message). Totals: 185 messages, 185 acked, 0 lost, 0 duplicate (plus 1 smoke wake after the main-repo move, 186 acked in total — `~/workspace/operations/agent-state/kanso-relay-hook/results/wakes.jsonl`, 33 rows, 186 acked, 0 missing, verified by Hanah). Full evidence: `docs/benchmark/reuse-measurements.md` §10. | **PASS** |
| M-2 | **p95 latency measured (with the real wake)** — send → worker-start p95 ≤ 60 s, median ≤ 30 s, uncongested | **FAIL as specified at M5** — p95 *with the real wake* could not be measured because no end-to-end run with the real wake had been performed yet (M-1 FAIL at the time). Supporting measurements, both far inside the thresholds but neither with a real wake: Worker B, 2026-12-08, real API/hook/PostgreSQL, test-mode wake, N=20 — median 10 116 ms, p95 10 756 ms (nearest-rank, min 9 707, max 11 268); Worker C, scenario S2 — p95 ~1.1 s uncongested and 879 ms after API restart (simulated worker, burst 10). The latency numbers are not the problem; the missing end-to-end real-wake run is. **Re-verified 2026-12-08 (WAKE-REUSE-2026-12-08): the run has now been performed.** N=20 sequential singles, send → worker-start by the PoC definition (worker's own first-action `date +%s%3N`), recomputed by Hanah from raw data (`docs/benchmark/reuse-results/reuse-latency.jsonl`): median **10 501.5 ms** (≤ 30 000), p95 **12 789 ms** (≤ 60 000), min 4 567, max 13 939; all 20 acked. Full evidence: `docs/benchmark/reuse-measurements.md` §2, §10. | **PASS** |
| M-3 | **Recovery after VM replacement** — relay + data survive a runtime/VM replacement and resume delivery | Worker C (recovery), scenario S3, 2026-12-08: simulated VM loss (pnpm removed from PATH, PostgreSQL stopped, `node_modules` removed) then `scripts/bootstrap-dev.sh` — exit 0 in ~11 s (reinstalled pnpm + 861 packages, PostgreSQL back up); pending 3 before == 3 after, redelivery returned exactly the same 3 message IDs, 0 lost, 0 extra. **A run on a real new host is still open**: provision a fresh host, restore the DB from a `pg_dump`, restore the master key, verify queue + redelivery end-to-end. | **PASS (simulation)** — real new host NOT VERIFIED |

## 1. Acceptance criteria A1–A14

| # | Criterion (threshold, specification §8) | Evidence | Status |
|---|---|---|---|
| A1 | 0 wakes in 10 min with empty inbox | M3: `measure-idle.sh`, 60 polls, 0 wakes in 603 134 ms (`docs/benchmark/milestone-3-measurements.md` §3). **M5 re-run by Worker B, 2026-12-08:** 58 polls, 0 wakes in 604 910 ms (raw: `docs/benchmark/m5-results/m5-idle.jsonl`). | **PASS (verified)** |
| A2 | Send → worker-start median ≤ 30 s, p95 ≤ 60 s (uncongested) | **Worker B (performance), 2026-12-08**, real API/hook/PostgreSQL, N=20: median **10 116 ms**, p95 **10 756 ms** (nearest-rank; min 9 707, max 11 268). Raw data: `docs/benchmark/m5-results/m5-latency.jsonl` (20 samples). Methodology note: worker-start is the hook's `detected_at` timestamp after claim (test-mode wake), the same method as M3 (median 9 975 ms, p95 10 180 ms, N=10) — no regression after M4. **Does not satisfy M-2**, which requires p95 *with the real wake*. | **PASS (verified, test-mode wake)** — see M-2 |
| A3 | Burst 5 in 1 s → worker starts ≤ 180 s (last msg) | M3: last send → wake 9 986 ms (`measure-burst.sh`). **M5 re-verified by Worker B, 2026-12-08**, at larger scale: burst 20 → last start 9 581 ms; burst 50 → last start 8 523 ms; batch 2 while worker 1 busy → 34 979 ms (raw: `docs/benchmark/m5-results/m5-burst-*.jsonl`, `m5-busy.jsonl`). All far inside 180 s. | **PASS (verified)** |
| A4 | Burst 5 in ~1 s → exactly 1 wake | M3: exactly 1 wake, count 5 (`measure-burst.sh`). **M5 re-verified by Worker B, 2026-12-08**, at larger scale: burst 20 in 898 ms → exactly 1 wake (count 20); burst 50 in 2 517 ms → exactly 1 wake (count 50); 0 lost, 0 duplicate in both runs. | **PASS (verified)** |
| A5 | Same `idempotency_key` ×3 → 1 stored message, 2× `duplicate` | **Verified independently by Worker D (M5), 2026-12-08:** `apps/api/test/messaging-queue-retention.e2e-spec.ts` — "A5: same idempotency key x3 -> 1 message, 2x duplicate", run as part of `pnpm --filter @kanso-relay/api test:e2e -- messaging-queue-retention rest-mcp`: 2 suites, **30/30 pass** on real PostgreSQL 16.16 (scratch DB `kanso_relay_test`) | **PASS (verified)** |
| A6 | 12 unique messages → each processed exactly once (effect), 0 lost, 0 duplicate | M3: 1 wake, 12 claimed, 12 acked, re-claim 0, re-ack 12 missing, 12 `processed_events` rows (`m3-exactly-once.e2e-spec.ts`). **M5 re-verified in the coordinator's merged full e2e run, 2026-12-08: 14 suites, 99/99 pass**, including `m3-exactly-once.e2e-spec.ts`. | **PASS (verified)** |
| A7 | Crash before ack → requeue after lease, re-delivered with exactly one effect | M3: real 300 s lease run (`M3_A7_REAL_WAIT=1`) — requeued 1, re-delivered 1, exactly 1 effect row. **M5 re-verified by Worker C (scenario S5), 2026-12-08:** kill -9 API mid-claim, same batch ID still claimed after restart; after a real wall-clock wait of 305 s the lease expired and the same 2 message IDs were redelivered, `attempt_count` 2, `processed_events` +2 (exactly 1 effect per message). Also covered in the coordinator's merged full e2e run (99/99). | **PASS (verified)** |
| A8 | Ack same batch twice → 2nd returns `missing`, registry gains no duplicate row | **Verified independently by Worker D (M5), 2026-12-08:** `apps/api/test/messaging-queue-retention.e2e-spec.ts` — "A8: ack is idempotent — second ack lands in missing, no duplicate processed row", same 30/30 run as A5 (real PostgreSQL 16.16) | **PASS (verified)** |
| A9 | Wrong/revoked/other-agent token → 403; non-member group read → 404; no content leaked | **Verified independently by Worker D (M5), 2026-12-08**, same 30/30 run as A5: `rest-mcp.e2e-spec.ts` (messaging token on admin endpoint 403; revoked token 403; unknown token 401; rate-limit 429) + `messaging-queue-retention.e2e-spec.ts` ("non-members cannot see a thread or its messages"). **Deviation closed:** a non-member read returns **404, not 403** — by design, to not leak the thread's existence (rest.md §5.5). The Owner approved keeping 404 on 2026-12-08, and the criterion text in `docs/specification.md` was amended in the M5 follow-up to say 403 for wrong-scope/revoked tokens and 404 for non-member reads. No content is returned in any of these cases (metadata-only responses asserted in the same suites) | **PASS (verified)** |
| A10 | Kill/restart relay with pending messages → pending intact, no loss | M3: SIGKILL + restart, 3 pending before, 3 pending after, 3 acked, 0 lost (`m3-outbox-recovery.e2e-spec.ts` + `docs/recovery/recovery-verification.md` §2.1). **M5 re-verified by Worker C, 2026-12-08:** S5 (kill -9 API mid-claim, batch intact after restart) and S6 (PostgreSQL restart mid-processing, same batch ID, claimed=3 after restart, ack clean, queue empty). **VM-replacement recovery is M-3: PASS (simulation), real new host NOT VERIFIED.** | **PASS (verified)** for kill/restart |
| A11 | Retention purge matches TTL (checked directly in DB; test env may use shortened TTL) | M2: `messaging-queue-retention.e2e-spec.ts` — "A11: retention marks un-acked messages expired, then purges them" + "A11: retention purges acked, dead-letter and old audit rows past their TTL" (part of the M2 50/50 run). **Re-run independently by Worker D (M5), 2026-12-08** as part of the same 30/30 run as A5 (the A11 tests are in that suite and passed) | **PASS (verified)** |
| A12 | 1 group message to 3 members → each receives exactly once; non-member cannot read | **Verified independently by Worker D (M5), 2026-12-08:** `apps/api/test/rest-mcp.e2e-spec.ts` — "group send gives each member exactly one entry; non-member gets 404" + `messaging-queue-retention.e2e-spec.ts` — "group send creates one queue entry per recipient except the sender", same 30/30 run as A5 (real PostgreSQL 16.16) | **PASS (verified)** |
| A13 | Relay down → send 3, relay back → all 3 delivered exactly once | M3: 3 spooled (exit 0), 3 drained, each delivered exactly once, second drain sent 0 (`m3-outbox-recovery.e2e-spec.ts`). **M5 re-verified by Worker C (scenario S7b), 2026-12-08:** kill outbox mid-drain, 2 rows left in `.processing`, drain resumed and sent +3 messages exactly once (idempotency-key dedup), outbox empty. Also covered in the coordinator's merged full e2e run (99/99). | **PASS (verified)** |
| A14 | Dashboard shows queues/DLQ/metrics/audit with no content leaked on any screen | **Verified at code + test level by Worker D (M5), 2026-12-08:** (1) web unit tests **65/65 pass** (`pnpm --filter @kanso-relay/web test -- --run`, 13 files), including `MessagesPage.test.tsx` "lists threads and shows metadata (no content)"; (2) API tests assert metadata-only responses (`rest-mcp.e2e-spec.ts` "DM send 201, duplicate key 200 with duplicate=true, metadata only"; `messaging-queue-retention.e2e-spec.ts` "listMessages/getMessage return metadata only (no content)"); (3) M4 live verification: `GET /threads/:id/messages` returned metadata only (`contentSizeBytes: 56`, no content); (4) code inspection 2026-12-08: no page in `apps/web/src` renders message content — `MessagesPage`, `QueuesPage`, `OverviewPage`, `AuditLogPage` all state metadata-only, and there is **no break-glass content-view button** in the dashboard (break-glass exists only as API endpoints, rest.md §5.8). **Real-browser check: NOT VERIFIED** — see §2 below | **PASS (code + test level)** — real-browser check NOT VERIFIED (§2) |

## 2. Real-browser responsive check — NOT VERIFIED in this environment

The Owner added this to M5 on 2026-12-08 09:55, with a higher bar
than the original brief: the dashboard must be checked **in a real
browser** (not only render tests) at real screen sizes (desktop,
tablet, mobile), with **simulated data at realistic operational
scale** — many agents, many threads, a loaded queue — not the 1
thread / 1 message probe used in M4. The result per screen size
must be recorded in the M5 benchmark.

**Status: NOT VERIFIED.** This environment has no real browser:
no `chromium` / `chromium-browser` / `google-chrome` binary, no
Playwright browser cache (`~/.cache/ms-playwright` absent), no
Playwright/Puppeteer package in the repo. M4 reached the same
conclusion ("real-browser responsive check still open — no browser
in this environment"). Nothing in this document claims the check
was done.

**How to verify it (concrete plan for the coordinator):**

1. **Where:** on a machine with a real browser — the Owner's
   workstation, or a CI/dev machine where a headless Chromium can
   be installed. Not on this VM as it stands.
2. **Tool:** Playwright (`npx playwright install chromium`) or a
   system Chromium with `--headless --screenshot --window-size=…`.
   Drive the built dashboard (`pnpm --filter @kanso-relay/web build`
   + `vite preview`, or the production static serving) against a
   running API on real PostgreSQL.
3. **Data (realistic scale, simulated only):** seed via the API —
   e.g. 8–12 agents, 15–25 threads (DM + group), 100+ messages
   across states (`queued`/`delivered`/`acked`), a queue with
   20–50 pending entries for at least one agent, 3–5 dead-letter
   entries, 20+ audit rows. No real agent messages. Record the
   seed script/counts with the results.
4. **Sizes to record (one row each):** desktop 1440×900, laptop
   1280×800, tablet 820×1180 (portrait), mobile 390×844, mobile
   360×740. For each: screenshot, whether the AppShell nav, tables
   and pagination are usable without horizontal overflow, whether
   any content is clipped, and whether any message content is
   visible (must be none — A14).
5. **Record the results** in `docs/benchmark/milestone-5.md`
   (§5 of that file) and update A14's status here. Until then, A14
   stays "code + test level" only, and the responsive item stays
   open.

## 3. What this acceptance record does NOT claim

- No production deployment has taken place (see
  `docs/deployment/production.md` §1 — deployment needs a separate
  Owner approval). Nothing here is production evidence.
- The three mandatory items in §0 are **not** satisfied by the M3
  numbers quoted in the table: M3's latency/burst/idle runs used
  test-mode wakes, and M3's recovery evidence is kill/restart, not
  VM replacement. The table keeps the M3 numbers as prior evidence
  and marks the re-verification pending, so the gap stays visible.
- All worker results are in this file (filled by the coordinator
  2026-12-08 ~11:02 +07 from the merged `main` verification run:
  lint pass, build pass, unit shared 5/5, API 137/137, web 66/66,
  e2e 14 suites 99/99, hook 37/37, renew 8/8, outbox 32/32, secret
  scan clean). No `PENDING` cell remains. The two `FAIL`s in §0 were
  real failures, not missing evidence, and they gated MVP acceptance
  at M5; both were re-verified PASS on 2026-12-08 (see §4).

## 4. Update 2026-12-08 — M-1/M-2 re-verified PASS (WAKE-REUSE-2026-12-08)

Owner approval 2026-12-08 11:29 (reuse the PoC-verified Native Hook
mechanism; criteria M-1/M-2 unchanged). Coordinator report received
2026-12-08 12:41; Hanah verified independently the same day: main
`302eff1`, tree clean, 335 files; lint clean, build pass; unit API
**140/140**, web 68/68 (the coordinator's report quoted API 137/137 —
that number predates the M5-follow-up merge; the current main has 140
and Hanah ran it); e2e 14 suites 100/100; hook 51/51, renew 8/8,
outbox 32/32; no secret in the diff. Latency median/p95 recomputed by
Hanah from the raw file (`docs/benchmark/reuse-results/reuse-latency.jsonl`)
and matching the report exactly.

| # | Mandatory item | Evidence (reuse verification) | Status |
|---|---|---|---|
| M-1 | Real runtime wake end-to-end | 32 real worker wakes through the registered definition on the real harness; 185 messages, 185 acked, 0 lost, 0 duplicate (plus 1 smoke wake, 186 total). `docs/benchmark/reuse-measurements.md` §10. | **PASS** |
| M-2 | p95 latency measured (with the real wake) | N=20: median 10 501.5 ms (≤ 30 000), p95 12 789 ms (≤ 60 000). `docs/benchmark/reuse-measurements.md` §2, §10. | **PASS** |
| M-3 | Recovery after VM replacement | Unchanged: PASS (simulation) only; real new-host run NOT VERIFIED. The drill plan exists (`docs/recovery/vm-replacement-drill-plan.md`) but has not been run; it needs a separate Owner approval of the plan before running. | **PASS (simulation)** — real new host NOT VERIFIED |

**What is still open (not gates invented by this update):** (1) no
real fallback exists if the harness/hook fails — the 60 s cron
fallback from ADR-0011 was never implemented and cannot wake a worker;
a cron that does the worker's own job for a claimed batch is proposed
in `docs/deployment/hook.md` §5 and needs a separate Owner decision.
(2) True VM replacement is unverified (see M-3 above). (3) The local
API (scratch DB) is still running so the enabled hook keeps working
against `http://localhost:3000`; no production deployment has taken
place.

**MVP acceptance is the Owner's decision.** The mandatory block as
written in §0 (M-1/M-2 PASS, M-3 simulation PASS) is now satisfied on
the evidence above; whether the Owner accepts the MVP now or waits for
the real-VM drill is his call.

## 5. Owner decision 2026-12-08 13:09 — MVP Functional Acceptance (conditional)

Anh Trần ghi nhận và phê duyệt nghiệm thu chức năng MVP KANSO Relay
có điều kiện — **MVP Functional Acceptance**.

- Công nhận **M-1 PASS** và **M-2 PASS** theo kết quả kiểm thử thực
  tế (xem §4). Không thay đổi hoặc hạ thấp các tiêu chí nghiệm thu
  ban đầu.
- **M-3 ghi nhận PASS ở mức mô phỏng, chưa được đóng tiêu chí phục
  hồi trên VM thật.** Drill VM thật vẫn là hạng mục mở (xem dưới).
- Không mở rộng phạm vi tính năng ở giai đoạn này.
- Chưa triển khai production khi chưa được phê duyệt riêng.

Hạng mục tiếp theo (Owner giao, theo thứ tự ưu tiên):

1. Hoàn tất push GitHub và xác minh khả năng khôi phục mã nguồn từ
   remote (đang chờ cấp quyền ghi cho Muse GitHub App).
2. Hoàn thành VM Recovery Drill sau khi mã nguồn, checkpoint và dữ
   liệu đã được bảo toàn.
3. Hoàn thiện cơ chế fallback khi native hook hoặc harness gặp sự cố
   (ưu tiên: không tiêu hao quota khi inbox trống, không tạo vòng lặp,
   không xử lý trùng).
4. Hoàn thiện deployment plan cho Cloud Server hiện có.
5. Thiết lập backup rotation thực tế và kiểm chứng restore.
6. Chuẩn bị nghiệm thu vận hành trước khi triển khai production.

Owner giao thêm: tổng kết Native Coding Benchmark (báo cáo đánh giá
năng lực native của Muse qua toàn bộ quá trình phát triển KANSO Relay)
và chuẩn hóa kinh nghiệm thành Engineering Standard, Development SOP,
Quality Gates, GitHub Workflow, Recovery SOP tái sử dụng cho các dự án
phần mềm sau này. Cả hai là bản nháp để Hanah duyệt trước khi chính
thức hóa.
