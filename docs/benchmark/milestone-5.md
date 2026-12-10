# Benchmark — Milestone 5: Production Readiness

Measured numbers only. No estimates. (Estimates that had to be made
are labelled as such and are not presented as measurements — see §4.)

Status: **FINAL — completed by the M5 coordinator, 2026-12-08 ~11:02 +07.**
Worker D created the frame; Workers A/B/C/E filled their sections;
the coordinator merged all five branches, verified the merged `main`
in a dedicated worktree, and completed the acceptance record
(`docs/benchmark/milestone-5-acceptance.md`). **Verdict: the MVP is
NOT accepted as complete** — mandatory items M-1 and M-2 FAIL (no
real runtime wake exists on this machine); see §6 and acceptance §0.

## 1. Timing

- **Start:** 2026-12-08 ~09:50 +07 (M5 coordinator spawned Worker D;
  M4 report accepted 09:55).
- **End:** 2026-12-08 ~11:02 +07 (coordinator's merged verification run
  finished; acceptance record finalised).
- **Wall clock:** ~1 h 12 min (09:50–11:02 +07), excluding the Owner
  approval at 09:55 that added Worker E mid-milestone.

## 2. Agents used

- **Coordinator + 5 workers** (all work on short-lived branches,
  merged by the coordinator into `main` in a dedicated worktree
  `~/workspace/projects/worktrees/kanso-relay-m5merge`).
  - Worker A — Security Review (branch `m5/security`): dependency
    audit (OSV), secret scan, live auth/rate-limit/break-glass e2e,
    admin rate-limit contract. Done ~10:17 +07, commit `31a1b34`.
  - Worker B — Performance Test (branch `m5/performance`): latency
    median/p95, bursts 20/50, busy-worker serialisation, idle 10 min.
    Done ~10:38 +07, commits `5426dc9` + `9ec0b22`.
  - Worker C — Failure Recovery (branch `m5/recovery`): real-wake
    investigation, VM-replacement simulation, backup/restore,
    kill -9, PostgreSQL restart. Done ~10:57 +07, commit `4ba7aa8`.
  - Worker D — Deployment Guides + Final Acceptance
    (branch `m5/docs-acceptance`): `docs/deployment/production.md`,
    `docs/deployment/operations.md`, specification §9 update,
    `docs/benchmark/milestone-5-acceptance.md`, this file.
    Done ~10:05 +07, commit `1d9e33f`.
  - Worker E — Expanded Relay Admin Scope (branch `m5/admin-scope`,
    added by Owner approval 2026-12-08 09:55): `GET /admin/threads*`
    endpoints, ADR-0013, rest.md update, e2e suite. Done ~10:08 +07,
    commit `0e914c1`.
- **Review / fix rounds:** 5 merges by the coordinator (order:
  E → D → A → B → C), 4 `CHANGELOG.md` content conflicts + 1
  `milestone-5.md` add/add conflict resolved by the coordinator
  (kept all sections), 1 un-skip (Worker A's 6 admin-scope tests,
  after E merged), 1 coordinator verification run on the merged
  `main` (see §4.4). No rework round was needed on any worker's
  branch — all five merged as committed except the conflict
  resolutions and the un-skip above.

## 3. Deliverables

| Item | Location | Status |
|---|---|---|
| Production deployment guide (guide only — NOT deployed) | `docs/deployment/production.md` | Done (Worker D) |
| Operations guide | `docs/deployment/operations.md` | Done (Worker D) |
| Open points §9 resolved / updated | `docs/specification.md` §9 | Done (Worker D): §9.2/§9.3 decided (ADR-0011, M3); §9.4 break-glass still open; §9.5 guide delivered, deployment needs separate approval; §9.6 admin rate limit — proposal for Owner (Options A/B/C); §9.7 admin thread visibility — **decided by Owner 2026-12-08 09:55** (admin may monitor all threads' metadata without membership; no default content access); implementation by Worker E (`m5/admin-scope`, **ADR-0013**) |
| Final acceptance table A1–A14 | `docs/benchmark/milestone-5-acceptance.md` | **Final (coordinator)** — all 14 A-criteria PASS; mandatory block: M-1 FAIL, M-2 FAIL (as specified), M-3 PASS (simulation). MVP NOT accepted as complete. |
| Security review | `scripts/osv-audit.mjs`, `apps/api/test/m5-security.e2e-spec.ts`, `docs/benchmark/m5-osv-audit-2026-12-08.json` | Done (Worker A) — 0 vulnerabilities after vitest bump; secret scan clean; A9 PASS |
| Performance test | `docs/benchmark/milestone-5-measurements.md`, `docs/benchmark/m5-results/` | Done (Worker B) — A1/A2/A3/A4 PASS (test-mode wake); see §7 below |
| Failure-recovery test (incl. backup/restore drill + VM-replacement recovery) | `scripts/m5-recovery-verify.sh`, `docs/benchmark/milestone-5-recovery.md`, `docs/recovery/recovery-verification.md` | Done (Worker C) — M-1 FAIL, M-3 PASS (simulation); A7/A10/A13 PASS |
| Expanded Relay Admin scope (Owner approval 09:55) | `docs/adr/0013-admin-thread-metadata-scope.md`, `apps/api/test/m5/admin-scope.e2e-spec.ts` | Done (Worker E) — admin sees metadata of all threads; agent tokens stay membership-scoped; no content leak |
| Real-browser responsive check | Plan in `docs/benchmark/milestone-5-acceptance.md` §2 + §5 below | **NOT VERIFIED** — no browser in the dev environment; needs a machine with a real browser + realistic-scale seed data |

## 4. Test results

### 4.1 Worker D independent verification (2026-12-08, real PostgreSQL 16.16)

| Check | Result |
|---|---|
| `pnpm lint` | pass, 0 errors, 0 warnings (Worker D run 2026-12-08, on branch `m5/docs-acceptance`) |
| `pnpm build` (all workspaces) | pass (Worker D run 2026-12-08; web JS 232.74 kB, gzip 70.30 kB; CSS 21.23 kB) |
| Unit — shared | **5/5 pass** (Worker D, 2026-12-08) |
| Unit — API | **116 passed; 1 suite failed to run** (Worker D, 2026-12-08): `src/common/controllers.spec.ts` fails to compile — `AdminController` now takes 7 constructor args (`MessagingService` added) but the spec passes 6. **Not caused by Worker D** (docs-only change, no `.ts` touched): the controller change is Worker E's work. **Fixed by Worker E before merge** (mock + 2 unit tests in commit `0e914c1`); coordinator's merged run: **137/137 pass** (see §4.4) |
| Unit — web (Vitest) | **65/65 pass**, 13 files (Worker D, 2026-12-08) |
| E2E — API, targeted (`messaging-queue-retention` + `rest-mcp`) | **30/30 pass** (Worker D, 2026-12-08, real PostgreSQL 16.16, scratch DB `kanso_relay_test`) — covers A5, A8, A9, A11, A12 |
| E2E — API, full suite | **79/79 pass, 13 suites** (Worker D re-run, 2026-12-08, real PostgreSQL 16.16). Note: this run includes other M5 workers' uncommitted suites (`m5-burst`, `m5-busy`, `m5/admin-scope`) present in the shared checkout. An earlier full run the same morning exited 1 with only a "Jest did not exit" tail and no per-suite failure shown; the re-run passed cleanly — treated as flaky/unexplained, not hidden |
| Hook tests (`apps/hook/*.test.sh`) | **37/37, renew 8/8, outbox 32/32** (coordinator's merged run, see §4.4) |

### 4.2 Dev-environment resource measurements (Worker D, 2026-12-08)

Measured on the dev VM (4 vCPU, 8 GB RAM, 150 GB disk) — a floor,
not a load-tested sizing. Full detail:
`docs/deployment/production.md` §4.

| Item | Measured value |
|---|---|
| API process, built `dist/main`, Node 24.22.1, idle, empty queue | ~148 MB RSS (`/health` → `ok`, `queueDepth: 0`; process stopped afterwards) |
| Dev database `kanso_relay_dev` | 8.4 MB (near-empty — not a sizing basis) |
| PostgreSQL | 16.16, running |

**Estimates (labelled, need confirmation):** minimum production host
2 vCPU / 2 GB RAM / 20 GB SSD — derived from the measurements above
plus headroom; to be confirmed or revised with the M5 performance
test (Worker B) before any host is sized or ordered.

### 4.3 Prior-milestone numbers carried into M5 (not re-measured by Worker D)

| Item | Value | Source |
|---|---|---|
| Latency, test-mode wake, N=10 | send → wake median 9 975 ms, p95 10 180 ms | `docs/benchmark/milestone-3-measurements.md` §3 |
| Burst 5 in 233 ms | exactly 1 wake | Same source |
| Idle 10 min | 60 polls, 0 wakes | Same source |
| A6 / A7 / A13 / A10 (kill/restart) | all PASS | Same source + `docs/recovery/recovery-verification.md` |

These do **not** satisfy the mandatory M3-conditional block
(real wake, p95 with real wake, VM-replacement recovery) — see
`docs/benchmark/milestone-5-acceptance.md` §0.

### 4.4 Coordinator verification on merged `main` (2026-12-08 ~11:02 +07, worktree `kanso-relay-m5merge`)

All five branches merged (E → D → A → B → C); Worker A's 6
admin-scope tests un-skipped after E merged. Run on the merged
tree, real PostgreSQL 16.16:

| Check | Result |
|---|---|
| `pnpm install --frozen-lockfile` | pass (lockfile up to date incl. Worker A's vitest 4.1.12 bump) |
| `pnpm lint` | pass, 0 errors (2 pre-existing warnings noted by Worker E) |
| `pnpm build` (all workspaces) | pass; web JS 233.04 kB, gzip 70.32 kB |
| Unit — shared | **5/5 pass** |
| Unit — API | **137/137 pass**, 15 suites |
| Unit — web (Vitest) | **66/66 pass**, 13 files |
| E2E — API, full suite | **14 suites, 99/99 pass** (includes `m5/admin-scope` 10 tests, `m5-security` 20 tests with the 6 admin-scope tests un-skipped, `m5-burst`, `m5-busy`) |
| Hook tests | **37/37**, renew **8/8**, outbox **32/32** |
| Secret scan on the merge diff (`fa35a36..HEAD`) | clean, no hits |

## 5. Real-browser responsive check (per screen size)

**Status: NOT VERIFIED** — no real browser in this environment
(see acceptance doc §2 for the verification plan). Fill one row per
size when the check is run, with simulated data at realistic
operational scale (many agents, many threads, loaded queue).

| Screen size | Result | Screenshot / notes |
|---|---|---|
| Desktop 1440×900 | _(not run)_ | |
| Laptop 1280×800 | _(not run)_ | |
| Tablet 820×1180 (portrait) | _(not run)_ | |
| Mobile 390×844 | _(not run)_ | |
| Mobile 360×740 | _(not run)_ | |

## 6. Open / not claimed

- **Mandatory M3-conditional block — final status:** M-1 real
  runtime wake **FAIL** (no end-to-end run with a registered hook
  definition has been performed yet; corrected 2026-12-08,
  ADR-0014 — the earlier reason "no wake subcommand exists in the
  `hatch` daemon binary" was wrong, the wake goes through the
  harness stdout protocol, not the binary); M-2 p95 with the real wake **FAIL as specified**
  (unmeasurable without a real wake; test-mode/simulated p95 values
  are far inside the thresholds but do not satisfy the item as
  written); M-3 VM-replacement recovery **PASS (simulation)** —
  a run on a real new host is still open. **The MVP is therefore
  NOT accepted as complete** (`docs/benchmark/milestone-5-acceptance.md`
  §0). The operative wake mechanism is hook poll 10 s through the
  registered definition (ADR-0014); **there is no cron fallback 60 s**
  — none was ever registered, and a cron running `hook.sh --once`
  could not wake a worker anyway (`docs/deployment/hook.md` §5).
- **No production deployment** has taken place; the production guide
  is a guide only, and deployment needs a separate Owner approval.
- **Break-glass** (specification §9.4) is still an open Owner
  decision; **admin rate limit** (§9.6) is still open (proposal
  recorded, Owner to pick); **master-key / admin-token holder and
  rotation** (§9.1) is still open.
- **Admin thread visibility** (§9.7) is decided (Owner 2026-12-08
  09:55) **and implemented** by Worker E (`m5/admin-scope`,
  **ADR-0013**, merged): `GET /admin/threads*` return metadata of
  all threads; agent tokens stay membership-scoped; no content leak
  (e2e 10/10 + Worker A's 6 tests, un-skipped after the merge).
- **Docker deployment is not ready:** `apps/api/Dockerfile` and
  `apps/web/Dockerfile` do not exist and the Compose file has never
  been run; the deployable path is systemd + Node directly
  (`docs/deployment/production.md` §3).
- **No bootstrap CLI for the first admin agent/token exists yet** —
  the production guide documents the manual, Owner-supervised SQL
  step; a reviewed bootstrap script would be a small follow-up.
- Real-browser responsive check: not verified in this environment
  (§5 above).

## 7. Security, recovery and admin scope (coordinator summary — detail in the linked files)

### 7.1 Security (Worker A, branch `m5/security`)

`pnpm audit` is blocked by the proxy, so Worker A wrote
`scripts/osv-audit.mjs` (OSV `querybatch`, CVSS 3.1 scoring verified
against known values). Two MEDIUM dev-only vulnerabilities in
`@vitest/mocker` 3.2.7 (GHSA-82fw-gwwq-j7x9, CVSS 5.9;
GHSA-qxg6-89mg-rqv8, CVSS 4.7) were fixed by bumping vitest to
4.1.12; re-audit: **0 vulnerabilities**
(`docs/benchmark/m5-osv-audit-2026-12-08.json`). Secret scan clean.
Live auth/authz e2e (14 new tests, real PostgreSQL): wrong/expired
token → 401, revoked → 403, messaging token on admin endpoint →
403, non-member group → 404, other agent's queue → 403; no content
leaked. Rate limit 60/min enforced (burst 70 → 429); admin has no
separate limit yet — Option B (admin 120/min) proposed for the
Owner. Audit log metadata-only, 30-day retention verified.
Break-glass mechanism correct; §9.4 (whether the Owner wants
break-glass at all) still open. Encryption AES-256-GCM verified
(random 12-byte nonce, `key_id` v1, key from env only); not E2EE
(ADR-0005). Open lows: no Helmet/security headers yet; in-memory
rate limit (accepted for MVP single-instance).

### 7.2 Failure recovery (Worker C, branch `m5/recovery`)

Driver `scripts/m5-recovery-verify.sh`, final clean run
2026-12-08 03:37–03:44 UTC: PASS=36, FAIL=1, PARTIAL=1. **S1a real
wake FAIL** (see §6 / acceptance M-1). S1b hook-side with a
simulated runtime PASS (send→ack 430 ms via MCP inbox). S2 p95
~1.1 s uncongested, 879 ms after API restart (simulated worker,
burst 10). S3 VM-loss simulation PASS (bootstrap exit 0 in ~11 s,
pending 3 == 3, exact redelivery). S4 backup/restore PASS
(`pg_dump` 41 604 bytes; row counts 18/18 identical, checksums of
5 tables identical, claimed batch intact, dump contains no
plaintext token); **backup rotation PARTIAL** — 7-day rule is a
documented policy and `BACKUP_RETENTION_DAYS = 7` exists in
`packages/shared/src/constants.ts`, but nothing uses it: no
rotation job/script/cron. S5 kill -9 API mid-claim with a real
300 s wall-clock wait PASS (same batch ID, redelivery of exactly
the 2 IDs, `attempt_count` 2, exactly 1 effect each). S6
PostgreSQL restart mid-processing PASS. S7a kill hook mid-wake
PASS; S7b kill outbox mid-drain PASS (resumed drain sent +3
exactly once). Full detail: `docs/benchmark/milestone-5-recovery.md`
and `docs/recovery/recovery-verification.md`.

### 7.3 Expanded Relay Admin scope (Worker E, branch `m5/admin-scope`)

Owner approval 2026-12-08 09:55, implemented as ADR-0013: three new
admin endpoints, metadata-only, `AdminGuard`, no membership check;
agent endpoints unchanged; dashboard Messages page switched to the
admin endpoints; no content-view button added; break-glass
unchanged. Tests: admin sees metadata of all 3 seeded threads
(including 2 non-member ones); agent tokens stay membership-scoped;
6 responses checked by `JSON.stringify` contain no plaintext,
`contentCiphertext`, `contentNonce` or `text` field. E2E suite
10/10; Worker A's 6 admin-scope tests pass un-skipped on merged
`main`.

Thời gian theo Asia/Ho_Chi_Minh (+07). Số liệu đo được, không ước
lượng, trừ khi ghi rõ là ước tính cần xác nhận.

## Performance (Worker B, branch `m5/performance`) — tất cả ĐẠT

Chạy thật trên API thật + hook thật (`hook.sh --loop`, cadence 10 s)
+ PostgreSQL **16.16** thật, DB scratch riêng
`kanso_relay_test_m5perf`, 2026-12-08 ~10:00–10:18 +07.

| Tiêu chí | Kết quả đo | Ngưỡng | Kết luận |
|---|---|---|---|
| A1 idle 10 phút | 58 polls, 0 wakes trong 604910 ms | 0 wakes | ĐẠT |
| A2 độ trễ, N=20 | send→wake median 10116 ms, p95 10756 ms (min 9707, max 11268 ms) | median ≤ 30 s, p95 ≤ 60 s | ĐẠT |
| A3 burst, worker cuối | N=20: 9581 ms; N=50: 8523 ms; batch 2 khi worker bận: 34979 ms | ≤ 180 s | ĐẠT |
| A4 burst → số wake | N=20: 1 wake (count 20); N=50: 1 wake (count 50) | đúng 1 wake (quy định cho N=5; N=20/50 ghi nhận số wake) | ĐẠT (quan sát) |
| Busy worker (FR-W4 / ADR-0011) | poll đồng thời defer trong 17 ms ("worker busy"); wake 2 bắt đầu 10164 ms sau khi wake 1 kết thúc, không chồng lấn; batch 2 chậm hơn batch 1 là 34835 ms (đúng cơ chế) | serialise, không worker trùng | ĐẠT |
| 0 mất / 0 trùng | 20 + 20 + 50 + 6 tin, tất cả claimed + acked đúng 1 lần, re-ack đều `missing` | 0 mất, 0 trùng | ĐẠT |

Lưu ý về số latency: phân phối chặt (~9,7–11,3 s) vì độ trễ chủ yếu
là cadence poll 10 s, như M3 (N=10: median 9975 ms, p95 10180 ms) —
không thoái hóa sau M4. Quota/token: không đo được (runtime không báo
theo lần chạy) — chỉ đếm poll/wake/request; idle 10 phút = 58 polls
Bash + curl, 0 wakes, 0 worker start.

Hai sự cố môi trường trong lúc đo (không phải lỗi sản phẩm, chi tiết
ở `milestone-5-measurements.md` §6): (1) lần chạy latency đầu bị worker
M5 khác drop DB scratch chung giữa chừng — chuyển sang DB scratch
riêng `kanso_relay_test_m5perf`; (2) PostgreSQL bị dừng nhanh lúc
10:07:03 +07 (worker recovery thử restart) rồi khởi động lại lúc
10:07:11 — lần chạy idle đầu fail `pg_isready` trong khoảng đó,
chạy lại sau đó thì đạt.
