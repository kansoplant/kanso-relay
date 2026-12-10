# Native Coding Benchmark — KANSO Relay

**Trạng thái: BẢN NHÁP — để Hanah duyệt trước khi chính thức hóa.**
Không phải bản nghiệm thu. Không thay đổi bất kỳ tiêu chí hay kết luận
nghiệm thu nào đã ghi trong `docs/benchmark/milestone-5-acceptance.md`.

- **Phạm vi:** toàn bộ quá trình phát triển KANSO Relay, từ commit đầu
  tiên trên `main` (`1feaba3`, 2026-12-07) tới `main` tại `fbe5b44`
  (merge quyết định MVP Functional Acceptance, 2026-12-08 13:11 +07).
- **Phương pháp:** chỉ dùng số liệu có căn cứ từ hồ sơ hiện có —
  các file `docs/benchmark/milestone-*.md`,
  `milestone-3-measurements.md`, `milestone-5-measurements.md`,
  `milestone-5-acceptance.md`, `milestone-5-recovery.md`,
  `milestone-5-responsive.md`, `reuse-measurements.md`, `CHANGELOG.md`,
  git log của repo, và hồ sơ MEMORY.md của Hanah về tiến trình dự án.
  Không chạy lại kiểm thử cho báo cáo này; không ước lượng số liệu.
  Chỗ nào chưa đo được thì ghi rõ "chưa đo được" kèm cách đo đề xuất
  (xem §8 và Phụ lục A).
- **Thời gian theo Asia/Ho_Chi_Minh (+07)** trừ khi ghi rõ UTC.
- **Người thực hiện:** worker hạng mục 7 (kế hoạch hậu-MVP), trên
  worktree riêng, branch `docs/native-benchmark`, từ `main` `fbe5b44`.

## 0. Tổng quan dự án

### 0.1 Dòng thời gian

| Hạng mục | Khoảng thời gian (ghi nhận) | Wall clock |
|---|---|---|
| M1 Foundation | 2026-12-07 21:08–21:40 | ~32 phút |
| M2 Core Messaging | 2026-12-07 22:14–23:39 | ~1 giờ 25 phút |
| M3 Native Integration | 2026-12-07 23:43 – 2026-12-08 01:27 (PHA 2); merge C ~08:59 | ~1 giờ 44 phút làm việc + khoảng dừng qua đêm |
| M4 Management Dashboard | 2026-12-08 09:06–09:55 | ~50 phút |
| M5 Production Readiness | 2026-12-08 09:50–11:02 | ~1 giờ 12 phút |
| WAKE-REUSE-2026-12-08 | 2026-12-08 11:29–12:41 | ~1 giờ 12 phút |
| M5 follow-up (responsive + các mục Owner duyệt) | 2026-12-08 11:40–12:09 (merge) | chạy responsive 15 phút; thời gian các mục khác chưa ghi riêng |
| MVP Functional Acceptance (Owner) | 2026-12-08 13:09–13:11 | quyết định + commit |

- **Span toàn dự án:** 2026-12-07 21:08 → 2026-12-08 13:11, tức
  **~16 giờ 03 phút**, trong đó khoảng dừng qua đêm 01:27–08:59 là
  ~7 giờ 32 phút.
- **Thời gian làm việc tích cực ghi nhận được:** M1–M5 + WAKE-REUSE
  cộng lại ≈ **6 giờ 55 phút** (415 phút). Đây là tổng các khoảng
  wall-clock của từng hạng mục, không phải tổng giờ công của từng
  agent — các worker chạy song song nên tổng giờ công lớn hơn, nhưng
  **chưa đo được** (xem §8.3).
- **Kết quả cuối:** MVP được Owner nghiệm thu chức năng có điều kiện
  ngày 2026-12-08 13:09 (M-1/M-2 PASS, M-3 PASS ở mức mô phỏng;
  `docs/benchmark/milestone-5-acceptance.md` §5). Không triển khai
  production. Không push GitHub (đang chờ cấp quyền ghi cho Muse
  GitHub App).

### 0.2 Quy mô mã nguồn tại `main` `fbe5b44`

| Chỉ số | Giá trị | Cách đếm / nguồn |
|---|---|---|
| Commit trên `main` | **113** | `git rev-list --count main` |
| Merge commit | **28** | `git log --merges main` (M1: 3, M2: 5, M3: 3, M4: 4, M5: 5, hậu-M5: 8) |
| Commit theo giai đoạn (kể cả merge) | M1: 7, M2: 26, M3: 23, M4: 15, M5: 18, hậu-M5: 24 | `git rev-list --count` theo khoảng giữa các merge commit |
| File được theo dõi | **335** | `git ls-files \| wc -l` tại `fbe5b44` |
| Dòng code nguồn (TS/TSX/sh/mjs, trừ test) | **~14 987** | `git ls-files` + `wc -l`, loại file `*.spec.*`, `*.test.*`, thư mục `test/` |
| Dòng code kiểm thử | **~4 828** | `git ls-files` các file `*.spec.ts`, `*.test.ts`, `*.test.tsx`, `*.test.sh` |
| ADR | **15** | `docs/adr/0001–0015` |
| Branch tồn tại trong repo | 28 (kể cả `main` và branch này) | `git branch -a` |

### 0.3 Tăng trưởng kiểm thử qua các milestone

Số liệu do coordinator kiểm chứng độc lập trên `main` sau merge
(không phải số worker tự báo). Chi tiết ở §4.

| Giai đoạn | Unit API | Unit web | Unit shared | E2E | Hook | Renew | Outbox |
|---|---|---|---|---|---|---|---|
| M1 | 1/1 | 1/1 | 5/5 | 1/1 | 15/15 | — | — |
| M2 | 126/126 | 1/1 | 5/5 | 50/50 | 15/15 | — | — |
| M3 | 135/135 | 1/1 | 5/5 | 67/67 | 37/37 | 8/8 | 32/32 |
| M4 | 135/135 | 65/65 | 5/5 | 67/67 | 37/37 | 8/8 | 32/32 |
| M5 (sau merge) | 137/137 | 66/66 | 5/5 | 99/99 | 37/37 | 8/8 | 32/32 |
| Cuối (`fbe5b44`; kiểm chứng tại `302eff1`/`a0da32b`, các commit sau đó chỉ là docs) | **140/140** | **68/68** | 5/5 | **100/100** | **51/51** | 8/8 | 32/32 (+ backup-rotate 21/21) |

---

## 1. Năng lực lập trình

**Nhận định:** Muse xây dựng được một hệ thống hoàn chỉnh, từ spec
tới code, test và tài liệu vận hành, trên stack TypeScript + NestJS +
React + PostgreSQL + Bash, trong ~7 giờ làm việc tích cực ghi nhận
được. Chất lượng code giữ ổn định qua 5 milestone: lint 0 lỗi ở mọi
lần kiểm chứng sau merge, không có lần nào build gãy trên `main`
được ghi nhận.

### 1.1 Phạm vi đã xây dựng (bằng chứng: cây file + CHANGELOG)

- **API NestJS** (`apps/api`): auth (Bearer token, SHA-256 hash,
  rotate/revoke, admin guard), crypto AES-256-GCM (master key chỉ từ
  env, nonce 12 byte, `key_id` v1), messaging (DM/group, idempotency
  key, mã hóa), queue (atomic claim `FOR UPDATE SKIP LOCKED`, lease
  300 s, renew +300 s tối đa 10 lần, requeue backoff, dead-letter sau
  5 lần, ack idempotent), retention (purge theo TTL), audit
  (metadata-only), policy/allowlist, rate limit 60 req/min (admin
  120 req/min sau follow-up, ADR-0015), REST + MCP (Streamable HTTP,
  JSON-RPC), break-glass inspect/purge có audit.
- **Hook Bash** (`apps/hook`): poll 10 s, claim batch, wake 1 lần/
  batch, seen dedup (TTL 240 s < lease 300 s), flock serialisation,
  outbox spool/drain, renew heartbeat 150 s, dry-run.
- **Dashboard React** (`apps/web`): design system, AppShell, 5 trang
  (Overview, Messages, Queues, Connections, Security), login bằng
  admin token (sessionStorage), poll 12 s, metadata-only, không nút
  xem nội dung.
- **Tài liệu:** specification, 15 ADR, REST/MCP contract, deployment
  (production, operations, hook, native-hook, bootstrap, dashboard),
  recovery (backup/restore, recovery-verification, VM drill plan),
  testing strategy, CHANGELOG theo Keep a Changelog.

### 1.2 Tín hiệu chất lượng

- **Lint/build:** `pnpm lint` 0 error, 0 warning ở mọi lần kiểm
  chứng sau merge M1–M5 và follow-up (ghi nhận trong từng file
  benchmark). Không có lần nào merge lên `main` trong tình trạng
  lint/build đỏ được ghi nhận.
- **TypeScript strict + migration versioned:** schema thay đổi qua
  migration TypeORM (Init, Allowlist, RenewalCount), áp dụng/thu hồi/
  áp dụng lại thành công trên DB scratch ở M2 và M3; không dùng
  `synchronize: true`.
- **Bảo mật theo thiết kế:** không cột plaintext nội dung tin nhắn;
  chỉ module `crypto` chạm master key; không log nội dung/secret;
  secret scan sạch ở mọi lần kiểm chứng merge (M1 grep, M5 scan diff
  `fa35a36..HEAD`, follow-up, reuse). Audit OSV 276 package: 0
  vulnerability sau khi bump vitest 3.2.7 → 4.1.12 (2 MEDIUM dev-only,
  GHSA-82fw-gwwq-j7x9 CVSS 5.9, GHSA-qxg6-89mg-rqv8 CVSS 4.7).
- **Kỷ luật không tuyên bố quá mức:** không claim exactly-once ở bất
  cứ đâu (at-least-once + idempotent processing); các số production
  sizing ghi rõ là ước tính cần xác nhận (2 vCPU / 2 GB / 20 GB).

### 1.3 Điểm yếu đã lộ trong quá trình viết code

- **Lỗi chỉ lộ khi chạy thật, không lộ qua unit/e2e:** M4 —
  `apps/api` import `express` trực tiếp nhưng không khai báo
  dependency, `node dist/main` lỗi `MODULE_NOT_FOUND` trong khi e2e
  vẫn pass (e2e không load `main.ts`). Chỉ live verification của
  coordinator mới bắt được (milestone-4.md, mục 5).
- **Lỗi phụ thuộc lẫn nhau giữa các worker:** M5 Worker D chạy unit
  thấy 116 pass + 1 suite fail compile vì Worker E đổi
  `AdminController` thêm constructor arg thứ 7 mà chưa sửa spec —
  Worker E sửa trước merge (milestone-5.md §4.1). Hệ thống branch
  ngắn + merge theo thứ tự đã xử lý được, nhưng lỗi chỉ lộ khi chạy
  trên checkout chung.
- **Một số quyết định kỹ thuật ban đầu sai và phải sửa sau:**
  `CryptoService` throw ở constructor khi thiếu `MASTER_KEY` làm
  `AppModule` không boot (M2, mục 4); `test-db.ts` fallback password
  rỗng (M3); `SLOW_WAKE_SECONDS` không export sang hook child (M5).
  Tất cả đều được sửa trong cùng milestone, có regression test hoặc
  kiểm chứng lại.

---

## 2. Điều phối native sub-agent

**Nhận định:** mô hình coordinator (depth 1) + worker (depth 2) chạy
được suốt 5 milestone + 2 workstream hậu-MVP, với 22 lượt worker và
6 lượt coordinator được ghi nhận rõ. Không có lượt worker nào phải
dispatch lại hay reassign trong toàn dự án. Điểm mạnh nhất là
coordinator kiểm chứng độc lập bằng cách chạy lại test, không tin
báo cáo worker.

### 2.1 Quy mô điều phối theo hạng mục

| Hạng mục | Coordinator | Worker | Cách tổ chức |
|---|---|---|---|
| M1 | 1 | 3 (A docs/spec/ADR, B schema/API, C scaffold/CI) | song song, không phụ thuộc nhau |
| M2 | 1 | 3 (A auth, B messaging, C REST+MCP sau merge A+B) | A+B song song, C sau |
| M3 | 1 | 3 (A hook, B outbox/recovery, C harness PHA 1 song song + PHA 2 sau merge) | A+B song song, C 2 pha |
| M4 | 1 | 4 (A design/overview, B API client, C security/testing, D bootstrap) | song song |
| M5 | 1 | 5 (A security, B performance, C recovery, D docs/acceptance, E admin-scope thêm giữa chừng theo phê duyệt Owner 09:55) | song song, merge theo thứ tự E→D→A→B→C |
| WAKE-REUSE | 1 | 3 (A sửa hook, B wrapper/definition/docs, C verify) | tuần tự theo phụ thuộc |
| M5 follow-up responsive | 1 | 1 | độc lập |
| **Tổng ghi nhận rõ** | **6 lượt** | **22 lượt** | |

- Các hạng mục follow-up khác (admin rate limit, A9 wording,
  break-glass, backup rotation, VM drill plan) **chưa ghi rõ phân
  công worker** trong hồ sơ — không suy đoán thêm.

- Cách đếm lượt coordinator: tổng 6 lượt là M1, M2, M3, M4, M5 và
  WAKE-REUSE (mỗi hạng mục một coordinator dispatch). Hàng
  "M5 follow-up responsive" ghi coordinator 1 vì có coordinator
  tham gia, nhưng không tính thêm lượt riêng: hạng mục này thuộc
  task M5-FOLLOWUP-2026-12-08 do Hanah trực tiếp điều phối cùng các
  hạng mục follow-up khác, không phải một coordinator dispatch mới.

### 2.2 Bằng chứng điều phối hiệu quả

- **0 re-dispatch / 0 reassign:** M1 ghi rõ "No re-dispatch of any
  worker was needed"; M5 ghi "No rework round was needed on any
  worker's branch — all five merged as committed except the conflict
  resolutions and the un-skip". Không milestone nào ghi nhận worker
  phải làm lại từ đầu hay bị thay thế.
- **Ngưỡng 2 vòng rework không bị chạm tới lần nào:** quy tắc
  AGENTS.md (2 vòng rework là ngưỡng re-evaluate) chưa từng phải áp
  dụng — mọi vòng sửa đều nằm trong 1–2 vòng review của coordinator.
- **Merge có trật tự, xử lý được phụ thuộc chéo:** M5 merge theo thứ
  tự E→D→A→B→C; Worker A có 6 test admin-scope phải skip tới khi E
  merge rồi mới un-skip — coordinator xử lý đúng thứ tự, không mất
  test nào.
- **Xung đột merge ít và được giải quyết giữ đủ nội dung:**
  tổng cộng **7 xung đột ghi nhận được** — M2: 1 (`CHANGELOG.md`),
  M3: 1 (`apps/hook/README.md`), M5: 5 (4 `CHANGELOG.md` + 1
  `milestone-5.md` add/add). Tất cả đều giữ cả hai phía.
- **Coordinator kiểm chứng độc lập, không tin báo cáo:**
  M1 coordinator chạy toàn bộ lint/build/test/migration và tìm ra
  4 mục sửa mà worker không báo; M2 tìm ra 4/8 mục sửa; M4 bắt 2 lỗi
  chỉ lộ khi chạy live; M5 Worker D kiểm chứng độc lập A5/A8/A9/A11/
  A12 bằng targeted e2e 30/30; Hanah kiểm chứng độc lập WAKE-REUSE
  (tính lại median/p95 từ raw JSONL, khớp đúng số báo cáo).

### 2.3 Quy tắc worktree-per-worker: học được, vi phạm, học lại

- **M3:** checkout chung bị đụng độ giữa các worker song song
  (B checkout branch làm hỏng 2 lần chạy e2e của C; file test của C
  xuất hiện/biến mất dưới chân B) → A, B, C chuyển sang worktree
  riêng; quy tắc được ghi lại "cần giữ cho M4–M5"
  (milestone-3.md, mục 4).
- **M5:** quy tắc **không** được áp dụng — các worker dùng chung
  checkout, hậu quả đo được: Worker B chạy latency fail 2 lần vì
  worker khác drop DB scratch chung giữa chừng; idle run fail vì
  worker recovery restart PostgreSQL lúc 10:07:03; worker security
  switch branch giữa lúc worker performance đang đo
  (milestone-5-measurements.md §6–§7). Worker B phải chuyển sang
  worktree riêng + DB scratch riêng (`kanso_relay_test_m5perf`) mới
  đo xong, và đề xuất khôi phục quy tắc worktree-per-worker.
- **Kết luận:** quy tắc đúng đã được phát hiện ở M3 nhưng không được
  thực thi ở M5; chi phí là ít nhất 3 lần chạy đo phải làm lại.
  Đây là lỗi quy trình, không phải lỗi năng lực từng agent.

### 2.4 Giới hạn của điều phối

- **Chưa đo được** thời gian làm việc của từng worker/coordinator
  riêng lẻ (chỉ có thời điểm xong việc ghi trong benchmark, vd M2
  Worker A xong 22:31, Worker B xong 22:43). Không phân biệt được
  worker nào nhanh/chậm, coordinator tốn bao nhiêu thời gian merge
  so với worker viết code.
- **Chưa đo được** số lần trao đổi / số lượt sửa giữa coordinator và
  worker (chỉ đếm được "vòng review" ghi trong benchmark: M1 1 vòng,
  M2 2 vòng, M4 1 vòng/worker + 6 vòng integration, M5 0 vòng rework).
- **Phụ thuộc vào 1 coordinator làm nút cổ chai:** mọi merge và mọi
  kiểm chứng cuối đều qua coordinator; M5 coordinator merge 5 branch
  + giải 5 xung đột + chạy verification cuối trong ~1 giờ 12 phút
  của cả milestone — không có số liệu tách riêng thời gian merge.

---

## 3. Autonomous Execution

**Nhận định:** chế độ Autonomous Execution chạy được trong phạm vi đã
phê duyệt: coordinator/worker tự quyết phương pháp, thứ tự merge,
cách sửa lỗi và cách đo, chỉ leo thang khi chạm quyết định thuộc về
Owner. Không có lần nào vượt phạm vi (không production, không push
GitHub, không mở rộng tính năng) được ghi nhận.

### 3.1 Quyết định tự chủ trong phạm vi (bằng chứng)

- **Kiến trúc và phương pháp:** chọn Modular Monolith, stack
  TypeScript + NestJS + React + PostgreSQL (thay đề xuất Python +
  Fly.io ban đầu, theo phê duyệt Owner); 15 ADR do agent soạn và
  quyết trong phạm vi, trừ các ADR gắn quyết định Owner (0013, 0015).
- **Cách đo:** Worker C (M3) tự xây harness e2e + script đo
  median/p95 từ JSONL thật; Worker B (M5) tự mở rộng burst lên N=20
  và N=50 ngoài yêu cầu N=5 của A4, ghi nhận thay vì assert.
- **Cách sửa lỗi:** coordinator tự quyết giữ cả hai phía khi giải
  xung đột merge, fast-forward branch Worker B sau khi kiểm tra
  parent + 1 file đổi (M3, mục 2), đổi thứ tự merge M5 (E trước A)
  để un-skip test đúng lúc.
- **Scope discipline:** M4 Worker B cố tình KHÔNG đưa break-glass
  purge/inspect vào web client (cần phê duyệt Owner từng lần);
  M5 Worker D ghi rõ production guide "chỉ là guide — NOT deployed".

### 3.2 Leo thang đúng chỗ (bằng chứng)

Các quyết định sau đều được đưa lên Owner thay vì tự quyết, và hồ sơ
ghi rõ thời điểm phê duyệt:

| Quyết định | Thời điểm / nguồn |
|---|---|
| M3 nghiệm thu có điều kiện (M-1/M-2/M-3 bắt buộc) | Owner 2026-12-08 09:10 |
| Thêm Worker E (admin-scope) giữa M5 | Owner 2026-12-08 09:55 |
| Giữ 404 thay vì 403 cho non-member read | Owner 2026-12-08 |
| Admin rate limit 120 req/min (Option B) | Owner 2026-12-08 |
| Giữ break-glass inspect + phê duyệt từng lần | Owner 2026-12-08 |
| Toàn bộ kế hoạch reuse Native Hook | Owner 2026-12-08 11:29 |
| MVP Functional Acceptance (có điều kiện) | Owner 2026-12-08 13:09 |
| Chưa quyết: production, VM drill thật, fallback, GitHub push lần đầu | vẫn mở, chờ Owner |

### 3.3 Tuân thủ ranh giới

- **Không production:** mọi tài liệu đều ghi rõ chưa deploy;
  `docs/deployment/production.md` §1 ghi deployment cần phê duyệt
  riêng; API local chỉ chạy trên scratch DB với dữ liệu giả lập.
- **Không push GitHub:** 0 push trong toàn dự án — repo
  `kansoplant/kanso-relay` đã được Owner tạo (2026-12-07 21:42)
  nhưng Muse GitHub App chưa được cấp quyền ghi; AGENTS.md cấm tự
  tạo remote / đăng nhập browser / dùng `gh` CLI, và không có lần
  nào vi phạm được ghi nhận.
- **Không mở rộng tính năng:** Owner ghi rõ "không mở rộng phạm vi
  tính năng ở giai đoạn này" (13:09); các hạng mục hậu-MVP đều là
  verification, docs, fallback, drill plan — không thêm tính năng
  mới vào relay.

---

## 4. Kiểm thử và nghiệm thu

**Nhận định:** đây là phần mạnh nhất của dự án. Mọi tiêu chí nghiệm
thu A1–A14 đều có bằng chứng đo thật trên PostgreSQL thật, hook thật,
API thật; số liệu được commit dưới dạng raw JSONL để tính lại được.
Tỷ lệ pass cuối: unit 140/140 + 68/68 + 5/5, e2e 100/100, hook
51/51, renew 8/8, outbox 32/32, backup-rotate 21/21. Hai tiêu chí
bắt buộc M-1/M-2 ban đầu FAIL, sau đó PASS nhờ reuse — và cả hai
trạng thái đều được ghi lại trung thực thay vì sửa lịch sử.

### 4.1 Kết quả đo chính (đo thật, không ước lượng)

| Tiêu chí | Kết quả đo | Ngưỡng | Nguồn |
|---|---|---|---|
| A1 idle 10 phút | M3: 60 polls, 0 wakes / 603 134 ms; M5: 58 polls, 0 wakes / 604 910 ms; reuse: 60 polls, 0 wakes / 600 014 ms | 0 wakes | milestone-3.md, milestone-5-measurements.md §4, reuse-measurements.md §8 |
| A2 latency (test-mode wake) | M3 N=10: median 9 975 ms, p95 10 180 ms; M5 N=20: median 10 116 ms, p95 10 756 ms | median ≤ 30 s, p95 ≤ 60 s | milestone-3-measurements.md, milestone-5-measurements.md §1 |
| A2 latency (real wake) | Reuse N=20: median **10 501,5 ms**, p95 **12 789 ms** (min 4 567, max 13 939) | median ≤ 30 s, p95 ≤ 60 s | reuse-measurements.md §2; Hanah tính lại từ raw, khớp đúng |
| A3 burst | M3: last send→wake 9 986 ms; M5: N=20 → 9 581 ms, N=50 → 8 523 ms, batch 2 khi worker bận → 34 979 ms | ≤ 180 s | milestone-3.md, milestone-5-measurements.md §2–§3 |
| A4 burst → 1 wake | M3: 5 tin → 1 wake; M5: N=20 → 1 wake, N=50 → 1 wake; reuse: 5/20/50 → 1 wake mỗi lần | đúng 1 wake | như trên + reuse-measurements.md §3–§4 |
| A6/A7/A8/A11/A12 | M3 đo thật (12 tin đúng 1 hiệu ứng; lease 300 s thật requeue đúng 1 hiệu ứng); M5 re-verify trong full e2e 99/99 | theo spec §8 | milestone-3.md, milestone-5-acceptance.md |
| A9 auth/authz | live e2e: unknown 401, expired 401, revoked 403, messaging token trên admin endpoint 403, non-member 404, không lộ nội dung | theo spec §8 | milestone-5.md §7.1 |
| A10 kill/restart | M3: SIGKILL 3 pending → 3 pending sau restart, 0 mất; M5: kill -9 API + restart PostgreSQL, cùng batch ID, 0 mất | 0 mất | milestone-3.md, milestone-5-recovery.md |
| A13 outbox | M3: relay chết → 3 spool → 3 gửi đúng 1 lần; M5: kill giữa drain, resume gửi +3 đúng 1 lần | đúng 1 lần | milestone-3.md, milestone-5-acceptance.md |
| A14 dashboard | code + test level (web 65/65, metadata-only asserts); real-browser 30/30 PASS sau follow-up (xem §4.3) | không lộ nội dung | milestone-5-acceptance.md, milestone-5-responsive.md |
| M-1 real wake | M5: FAIL (chưa có end-to-end); reuse: **PASS** — 32 wake thật, 185 tin, 185 acked, 0 mất, 0 trùng (+1 smoke wake = 186) | end-to-end thật | reuse-measurements.md §10 |
| M-2 p95 real wake | reuse: median 10 501,5 ms, p95 12 789 ms | như A2 | reuse-measurements.md §2 |
| M-3 VM replacement | PASS (mô phỏng): bootstrap exit 0 trong ~11 s, pending 3 == 3, redelivery đúng 3 ID | — | milestone-5-recovery.md; drill thật CHƯA chạy |

### 4.2 Phương pháp đo tốt

- **Raw data commit kèm:** M5 `docs/benchmark/m5-results/` (JSONL +
  summary JSON + run log từng lần chạy); reuse
  `docs/benchmark/reuse-results/`; responsive
  `docs/benchmark/responsive/` (40 screenshot + `results.json`).
  Mọi số trong báo cáo đều tính lại được — Hanah đã tính lại
  median/p95 của reuse từ raw và khớp đúng số worker báo cáo.
  (Ngoại lệ: M3 `m3-results/` bị gitignore, không commit — xem §9.)
- **Định nghĩa đo rõ ràng và nhất quán:** median/p95 nearest-rank
  (`ceil(0.95 × N)`), định nghĩa "worker-start" ghi rõ trong từng
  file đo; khi định nghĩa đổi (từ `detected_at` sang worker tự ghi
  `date +%s%3N`), sự khác biệt ~2 s (harness spawn) được ghi rõ và
  giải thích, không giấu.
- **Chạy thật trên stack thật:** API thật + hook thật + PostgreSQL
  16.15/16.16 thật + DB scratch riêng từng lần đo; dữ liệu giả lập
  hoàn toàn, DB dev không bị động tới.
- **Không hạ tiêu chí để tuyên bố xong:** M5 kết luận MVP NOT
  accepted khi M-1/M-2 FAIL; acceptance record giữ nguyên verdict
  FAIL làm lịch sử khi M-1/M-2 được re-verify PASS sau reuse.

### 4.3 Real-browser responsive: từ NOT VERIFIED tới 30/30 PASS

- M4 và M5 ban đầu đều ghi NOT VERIFIED (không có browser trong môi
  trường). Follow-up đã cài Playwright 1.65.2 + Chrome for Testing
  ngoài repo (do `pnpm add -D playwright` fail vì lỗi EPERM lockfile
  — xem §9) và chạy check thật: 5 viewport × 5 trang + messages-detail
  + 2 tab Security, seed vận hành thật (10 agent, 20 thread, 120 tin
  nhắn → 186 queue entries, 1 dead-letter). Kết quả cuối sau sửa lỗi:
  **30/30 PASS** (25 viewport × page + 5 console/network), 0 console
  error, 0 failed request (milestone-5-responsive.md).

### 4.4 Điểm yếu của kiểm thử

- **E2E không load `main.ts`:** lỗi `express` không khai báo (M4)
  qua mặt toàn bộ e2e; chỉ live verification bắt được. Nghĩa là
  "e2e 100/100 pass" không bao hàm "app chạy được từ `dist/main`".
- **Flaky run không giải thích được:** M5 full e2e lần đầu exit 1
  chỉ với tail "Jest did not exit", không có per-suite failure; chạy
  lại thì pass — ghi là flaky/unexplained, không giấu
  (milestone-5.md §4.1). M5 busy-spec có 1 lần fail transient FR-W5
  500 (`expected 200, got 500`) rồi pass lại 3/3
  (milestone-5-measurements.md §6.5). Không có log flaky-rate theo
  dõi xuyên suốt.
- **CI chưa từng chạy:** `.github/workflows/ci.yml` chỉ được validate
  YAML (`yaml.safe_load`) ở M1; chưa từng execute vì chưa có remote.
  Mọi kiểm chứng đều là chạy tay trên VM dev.
- **Docker chưa từng chạy:** `docker-compose.yml` chỉ validate YAML;
  không có Docker trên máy; Dockerfile cho api/web không tồn tại
  (M5 §6). Đường deploy container chưa được kiểm chứng.

---

## 5. Phát hiện và khắc phục lỗi

**Nhận định:** hệ thống "coordinator kiểm chứng độc lập" bắt được
nhiều lỗi mà worker không tự báo, kể cả 2 lỗi dashboard thật chỉ lộ
trong browser thật và 1 kết luận nghiệm thu sai hoàn toàn (M-1).
Tổng cộng ít nhất **17 mục sửa do coordinator tự tìm ra** (không tính
sửa theo báo cáo worker). Mọi lỗi đều có regression test hoặc kiểm
chứng lại sau sửa — trừ 1 trường hợp (xem §5.3).

### 5.1 Lỗi do coordinator kiểm chứng tìm ra (worker không báo)

| # | Lỗi | Tìm ra ở | Cách sửa / bằng chứng |
|---|---|---|---|
| 1 | Hook ở `agents/hook/` nhưng docs nói `apps/hook/` (5 file) | M1 | thống nhất về `apps/hook/` |
| 2 | Migration CLI không chạy (ESM import, thiếu `.js`, double export) | M1 | 3 lần thử → `typeorm-ts-node-commonjs` + single-export data source |
| 3 | Shared package chỉ có placeholder echo test | M1 | thay bằng 5 test thật (+2 lần sửa ESLint/`node --test`) |
| 4 | Build artifact commit nhầm (`*.tsbuildinfo`, emitted config) | M1 | gỡ khỏi commit + `.gitignore` (root cause: `sed` fail làm đứt chuỗi `&&`) |
| 5 | `CryptoService` throw khi thiếu `MASTER_KEY` → AppModule không boot | M2 | lazy key resolution |
| 6 | `test-db.ts` thiếu `AllowlistEntry` + migration Allowlist | M2 | thêm vào `TEST_ENTITIES`/`TEST_MIGRATIONS` |
| 7 | Mật khẩu role `kanso_relay` bị đổi trong lúc 2 worker song song | M2 | khôi phục về giá trị dev trong `.env.example` |
| 8 | Suite `rest-mcp` fail 14/15 vì `DATABASE_URL` rò rỉ từ shell | M2 | xóa `DATABASE_URL` trong suite, khôi phục ở `afterAll` |
| 9 | Harness `pollUntilWake` match wake cũ → A7 real-wait trả về ngay | M3 | chỉ match wake ghi sau khi bắt đầu chờ |
| 10 | `test-db.ts` fallback password rỗng → suite fail 9/9 trong clean shell | M3 | fallback chain như `test-env.ts` |
| 11 | `express` không khai báo dependency → `dist/main` lỗi `MODULE_NOT_FOUND` | M4 | khai báo `"express": "5.2.1"` |
| 12 | Duplicate key `"@kanso-relay/shared"` trong `apps/web/package.json` | M4 | gỡ key trùng |
| 13 | `AdminController` thêm arg thứ 7 làm `controllers.spec.ts` fail compile | M5 | Worker E sửa mock + 2 unit test trước merge |
| 14 | `SLOW_WAKE_SECONDS` không export sang hook child → slow-wake dùng default 20 s thay vì 5 s | M5 | set `process.env.M5_SLOW_WAKE_SECONDS` trong `beforeAll` |
| 15 | Busy-spec flake: tick poll rơi giữa lúc gửi batch 1 → claim thiếu 1 tin | M5 | loop chỉ start sau khi batch 1 gửi xong |
| 16 | **Queues page request storm** — `load` phụ thuộc data nó set → tự trigger loop, ~71 req `GET /admin/queues*` trong 15 s, đốt hết budget 60 req/min và 429 chính trang mình | M5 follow-up responsive | `load` chỉ phụ thuộc `[api, deadOffset]`; flag qua ref; sau sửa 3+2 req/15 s, 0 429; regression test fake timers (mount + 2500 ms = đúng 3 call/endpoint) |
| 17 | **Dead-letter table overflow 12 px tại mobile 360 px** | M5 follow-up responsive | bọc `overflow-x-auto`; regression test pin wrapper |

### 5.2 Kết luận nghiệm thu sai và cách sửa — bài học lớn nhất

- **M-1 FAIL với lý do sai (M5 Worker C):** kết luận "không có cơ
  chế wake thật" dựa trên việc tìm subcommand `wake` trong binary
  `hatch` 0.1.0 và tìm hàm `wake` trong repo — cả hai đều sai chỗ.
  Cơ chế thật (harness stdout protocol qua
  `~/hooks/runtime/hatch_hook_runtime.sh`) đã tồn tại suốt thời gian
  đó; chỉ thiếu hook definition được đăng ký. Sai lầm được Hanah
  phát hiện qua điều tra độc lập (WAKE-INVESTIGATION-2026-12-08,
  xong 2026-12-08 11:25), ghi vào ADR-0014, và M-1 được re-verify
  PASS sau reuse (33 wake thật, 186 tin acked — 32 wake đo chính
  thức + 1 smoke wake sau khi chuyển về main repo; xem §8.2).
- **Huyền thoại "cron fallback 60 s":** từ M3 (ADR-0011) tới M5,
  hồ sơ đều ghi cơ chế vận hành là "hook poll 10 s + cron fallback
  60 s". Điều tra wake mới phát hiện cron đó **chưa từng được đăng
  ký**, và dù có đăng ký thì `hook.sh --once` cũng không wake được
  worker (không có runtime `wake` ngoài harness). Một niềm tin sai
  tồn tại qua 2 milestone vì không ai kiểm chứng sự tồn tại của cron.
- **Điểm tích cực:** cả hai sai lầm đều được phát hiện bởi kiểm chứng
  độc lập và sửa công khai trong hồ sơ (giữ verdict FAIL cũ làm lịch
  sử, ghi rõ lý do đúng), không sửa lặng lẽ.

### 5.3 Hạn chế của việc khắc phục

- **Backup rotation PARTIAL → sửa ở follow-up:** M5 phát hiện
  `BACKUP_RETENTION_DAYS = 7` tồn tại nhưng không có gì dùng nó
  (không job/script/cron). Follow-up đã thêm `scripts/backup-rotate.sh`
  + 21 test; nhưng **production schedule + vị trí lưu trữ vẫn mở**
  (guide D-8), và restore từ backup rotation chưa được kiểm chứng
  end-to-end.
- **Không có số liệu "thời gian sửa lỗi":** hồ sơ ghi số lần sửa và
  số vòng review, nhưng không ghi thời gian từng lần sửa tốn bao lâu
  — không đo được chi phí sửa lỗi theo loại lỗi.

---

## 6. Khôi phục sau runtime restart

**Nhận định:** phục hồi sau restart là phần được kiểm chứng kỹ thứ
hai sau latency, với cả sự cố thật lẫn mô phỏng. Kết quả: mọi lần
restart ghi nhận được đều phục hồi không mất tin nhắn. Điểm mở duy
nhất — và là điểm mở lớn nhất của toàn dự án — là **VM replacement
thật chưa từng chạy**.

### 6.1 Sự cố thật (không phải mô phỏng)

| Sự kiện | Thời điểm | Kết quả | Nguồn |
|---|---|---|---|
| PostgreSQL trên VM biến mất giữa phiên Worker C (cùng lúc `pnpm` mất khỏi PATH) | M2 | Worker C cài lại PostgreSQL 16.15 từ apt cache, tạo lại role/DB; công việc tiếp tục | milestone-2.md |
| Runtime restart xóa PostgreSQL + pnpm + node_modules + worktree `/tmp` | M3 | Coordinator cài lại PostgreSQL 16.15, tạo lại role `kanso_relay` + DB dev, cài lại pnpm 9.15.4, chạy lại toàn bộ kiểm chứng từ đầu; không mất dữ liệu test (DB scratch dựng lại được) | milestone-3.md |
| PostgreSQL fast shutdown + restart lúc 10:07:03–10:07:11 trong lúc đo idle | M5 | Idle run fail `pg_isready`, chạy lại sau khi DB lên thì PASS (58 polls, 0 wakes); không mất dữ liệu | milestone-5-measurements.md §6.2 |
| API restart 42 s trong lúc reuse verify | WAKE-REUSE | 3 poll ghi `failed` (không decision line), tự resume khi API lên; post-restart e2e 6 202 ms, acked 1/1 | reuse-measurements.md §9 |

### 6.2 Mô phỏng có kiểm chứng

| Kịch bản | Kết quả đo | Nguồn |
|---|---|---|
| Bootstrap sau mất môi trường dev (pnpm mất, PostgreSQL dừng, `node_modules` rename) | M4: restore trong **~22 s**, exit 0; unit 141/141, e2e 67/67 sau `pnpm build` | milestone-4.md |
| VM-loss simulation (pnpm khỏi PATH, PostgreSQL dừng, `node_modules` xóa) + `bootstrap-dev.sh` | M5 S3: exit 0 trong **~11 s** (cài lại pnpm + 861 package); pending 3 == 3, redelivery đúng 3 ID, 0 mất 0 thừa | milestone-5-recovery.md |
| Kill -9 API giữa claim + chờ lease 300 s thật | M5 S5: cùng batch ID sau restart; sau 305 s lease hết, đúng 2 ID redelivered, `attempt_count` 2, đúng 1 effect/tin | milestone-5-acceptance.md (A7) |
| Kill hook giữa wake / kill outbox giữa drain | M5 S7a/S7b: resume đúng, +3 tin đúng 1 lần | milestone-5.md §7.2 |
| Seen-but-no-worker (hook claim nhưng không có worker) | Reuse §7: lease hết → requeue backoff 10 s → re-claim sau khi seen TTL 240 s hết → worker thật ack, đúng 1 effect; tổng 315 253 ms (~5,25 phút, chủ yếu là chờ lease 300 s) | reuse-measurements.md §7 |
| Backup/restore | M5 S4: `pg_dump` 41 604 bytes; row count 18/18 giống nhau, checksum 5 bảng giống nhau, batch claimed nguyên vẹn, dump không chứa plaintext token | milestone-5.md §7.2 |

### 6.3 Chưa kiểm chứng

- **VM replacement thật: CHƯA.** Chỉ PASS ở mức mô phỏng. Drill
  plan đã có (`docs/recovery/vm-replacement-drill-plan.md`) nhưng
  chưa chạy; cần Owner phê duyệt plan trước (acceptance §4, §5).
- **Fallback khi hook/harness down: KHÔNG CÓ.** Không có fallback
  thật nào (xem §9). Tin nhắn an toàn trong PostgreSQL nhưng latency
  không giới hạn tới khi hook được khôi phục.
- **Số lần restart thật ghi nhận được: 3** (M2 PG mất, M3 runtime
  restart, M5 PG fast shutdown) + 1 API restart có chủ đích ở reuse.
  Không có số liệu về tần suất restart của runtime nói chung — chỉ
  có các sự kiện này vì chúng ảnh hưởng tới công việc đang chạy.

---

## 7. Quản lý mã nguồn

**Nhận định:** quản lý mã nguồn tuân thủ kỷ luật tốt trên local
(branch ngắn, merge có review, không force push, secret scan sạch),
nhưng **chưa từng có remote** — toàn bộ 113 commit chỉ tồn tại
local, CI chưa từng chạy, và không có backup ngoài máy. Đây là rủi
ro lớn nhất về quản lý mã nguồn, đã được Owner biết và đang chờ cấp
quyền GitHub App.

### 7.1 Bằng chứng kỷ luật tốt

- **Branch ngắn theo work unit:** `m1/<slug>`, `m2/<slug>` …,
  `m5/<slug>`, `reuse/*`, `followup/*`; merge vào `main` chỉ khi
  đủ checklist "Before merge" (lint, build, test, migration
  reversible, secret scan, docs cập nhật, CI green) — AGENTS.md.
- **Commit message tiếng Anh, mệnh lệnh, có scope prefix**
  (vd `m2(queue): add lease renewal`, `m5f(acceptance): …`); mỗi
  thay đổi hành vi/docs đáng kể đều kèm entry `CHANGELOG.md`.
- **Không force push / không xóa lịch sử trên `main`:** quy tắc cấm
  trong AGENTS.md; git log không ghi nhận dấu hiệu vi phạm (28 merge
  commit, lịch sử tuyến tính theo từng giai đoạn, không có commit
  rewrite).
- **Secret scan sạch ở mọi lần kiểm chứng merge** (M1, M5 diff scan,
  follow-up, reuse). Token test luôn sinh fresh mỗi lần chạy, không
  commit `.env`.
- **ADR cho mọi quyết định kiến trúc:** 15 ADR, kể cả ADR-0014 sửa
  sai kết luận cũ — quyết định không bị chôn trong commit message.

### 7.2 Điểm yếu

- **0 push, 0 remote backup:** repo `kansoplant/kanso-relay`
  (Private) đã được Owner tạo 2026-12-07 21:42, nhưng Muse GitHub
  App chưa được cài/chọn repo nên chưa push được lần nào. Toàn bộ
  113 commit + mọi raw result đo đạc chỉ nằm trên VM dev — VM này
  đã từng bị runtime restart xóa PostgreSQL/pnpm/node_modules (M3).
  Rủi ro mất mã nguồn là có thật cho tới khi push đầu tiên xong và
  verify restore từ remote (hạng mục Owner giao ưu tiên số 1 sau
  MVP).
- **CI chưa từng chạy** (xem §4.4). Checklist "CI is green" trong
  AGENTS.md chưa từng được thực thi — mọi merge dựa vào kiểm chứng
  tay của coordinator trên VM.
- **Lockfile EPERM (overlay FS):** `pnpm install` không ghi được
  lockfile/`node_modules/.modules.yaml` vì `chown` bị từ chối —
  xuất hiện ở M2 (phải thêm entry `@kanso-relay/shared` bằng tay),
  M4 (thiếu entry `express` làm bootstrap fail), M5 (vitest bump
  phải đổi group file sang `chgrp 0`), và chặn luôn `pnpm add -D
  playwright`. Đây là lỗi môi trường dai dẳng nhất dự án: 4 lần
  xuất hiện, 4 cách workaround khác nhau, chưa có sửa gốc.
- **Một worktree trỏ nhầm trong lúc verify:** reuse dùng override
  `KANSO_RELAY_HOOK_SH` trỏ vào worktree thay vì main checkout
  (đã ghi rõ là verification-only và đã gỡ sau merge; wrapper backup
  ở `/tmp`, không commit). Quy trình đúng đã được ghi lại, nhưng
  việc này cho thấy đường dẫn cài đặt và đường dẫn repo dễ lệch
  nhau.

---

## 8. Thời gian và quota có thể đo được

### 8.1 Thời gian (đo được)

Xem bảng §0.1. Tóm tắt:

- **Mỗi milestone xong trong 32 phút – 1 giờ 44 phút** wall-clock
  (M1 32', M2 1h25', M3 1h44' + merge cuối, M4 50', M5 1h12',
  WAKE-REUSE 1h12').
- **Tổng thời gian làm việc tích cực ghi nhận được ≈ 6 giờ 55 phút**
  trong span ~16 giờ (có ~7,5 giờ dừng qua đêm).
- **Song song hóa hiệu quả:** M1 3 worker song song xong trong 11
  phút (21:11–21:22); M5 5 worker song song xong trong ~1 giờ 12
  phút cả merge + verification. Worker dài nhất M1 chỉ 11 phút;
  M2 Worker B 29 phút là worker lâu nhất được ghi thời gian riêng.
- **Coordinator verification chiếm tỷ trọng lớn:** M1 coordinator
  18 phút trên tổng 32 phút (~56%); M4 coordinator làm 6–7 vòng
  integration fix sau khi 4 worker xong trong ~16 phút. Không có
  số tách riêng cho M2/M3/M5.

### 8.2 Quota / token: CHƯA ĐO ĐƯỢC

- **Không milestone nào đo được quota/token tiêu thụ.** Mọi file
  benchmark đều ghi cùng một câu: runtime không báo token theo từng
  lần chạy ("the runtime reports no per-run token usage"). Không có
  con số token nào trong toàn bộ hồ sơ — báo cáo này cũng không bịa
  ra con số nào.
- **Chỉ có số đếm thay thế (proxy), đã đo thật:**
  - Idle 10 phút = 58–60 poll Bash + curl, **0 wake, 0 worker start**
    (M3/M5/reuse). Worker start là thứ duy nhất tốn token AI trong
    thiết kế này (NFR-2).
  - Reuse toàn bộ: **33 wake thật, 186 tin acked** (1 probe + 20
    latency + 5 + 20 + 50 + 1 dedup + 53 busy-run-1 + 33 busy-run-2
    + 1 recovery + 1 post-restart + 1 smoke wake sau khi chuyển về
    main repo — 32 wake đo chính thức ack 185 tin, smoke wake ack
    thêm 1 tin; `wakes.jsonl` 33 dòng, 186 acked, 0 missing).
  - M5 performance: 96 tin (20 + 20 + 50 + 6), 0 mất/0 trùng; 64
    HTTP request trong lần đo latency N=20.
  - Số poll/wake/request được ghi trong raw JSONL của M5 và reuse,
    tính lại được; nhưng **không có hệ số chuyển đổi sang token**,
    nên không thể suy ra chi phí token từ các số này.
- **Cách đo đề xuất cho lần sau (xem Phụ lục A):** ghi số wake làm
  đơn vị chi phí chính (1 wake = 1 worker spawn = đơn vị tốn token
  duy nhất); nếu runtime có báo cáo usage theo allowance thì log
  allowance trước/sau mỗi milestone; đếm số lần spawn worker +
  số poll + số request trong mọi lần đo (đã làm ở M5/reuse — giữ
  nguyên); ghi thời gian từng worker/coordinator riêng để tính
  giờ công.

### 8.3 Những gì khác chưa đo được

| Mục | Trạng thái | Cách đo đề xuất |
|---|---|---|
| Token/quota tiêu thụ chính xác (từng agent, từng milestone) | chưa đo được | xem §8.2 |
| Thời gian làm việc của từng worker / coordinator riêng lẻ | chưa đo được (chỉ có thời điểm xong việc) | ghi `start`/`end` từng worker vào benchmark của milestone; coordinator ghi riêng thời gian merge + verification |
| Tổng giờ công (sum, không phải wall-clock) | chưa đo được | cộng thời gian từng agent từ bảng trên |
| Số lượt trao đổi coordinator↔worker / số prompt | chưa đo được | đếm số lần dispatch + số lượt sửa trong log điều phối |
| Tỷ lệ flaky test | chưa đo được (chỉ 2 sự kiện rời rạc được ghi: M5 full e2e exit 1 không rõ nguyên nhân; FR-W5 500 transient) | log mọi lần chạy test (pass/fail/flaky) vào file benchmark, tính tỷ lệ theo milestone |
| Thời gian sửa từng lỗi (§5) | chưa đo được | ghi thời gian phát hiện → sửa xong cho từng mục |
| Chi phí vận hành thực (host, backup storage) | chưa đo được (chưa deploy) | đo sau khi có deployment plan + chạy thật |
| Độ bao phủ test (coverage %) | chưa đo được (không có báo cáo coverage trong hồ sơ) | chạy coverage (Jest/Vitest) ở lần kiểm chứng cuối mỗi milestone và ghi số |

---

## 9. Các giới hạn đã phát hiện

| # | Giới hạn | Bằng chứng |
|---|---|---|
| L1 | **Quota/token không đo được.** Runtime không báo per-run; mọi ước tính chi phí AI đều không có căn cứ. | M1/M2/M3/M5/reuse đều ghi rõ; §8.2 |
| L2 | **Không có browser trong môi trường dev** cho tới follow-up. M4/M5 ban đầu đều NOT VERIFIED responsive; phải cài Playwright ngoài repo. | milestone-5-acceptance.md §2; milestone-5-responsive.md §5 |
| L3 | **Không có Docker trên máy.** Compose chưa từng chạy; Dockerfile api/web không tồn tại; đường deploy container chưa kiểm chứng. | milestone-1.md, milestone-5.md §6 |
| L4 | **CI chưa từng chạy; chưa từng push GitHub.** Mọi merge dựa vào kiểm chứng tay; 113 commit chỉ nằm local. | milestone-1.md; §7.2 |
| L5 | **VM replacement thật chưa kiểm chứng** (chỉ mô phỏng PASS). | acceptance §0 M-3; §6.3 |
| L6 | **Không có fallback khi hook/harness down.** Cron fallback 60 s chưa từng tồn tại (niềm tin sai từ M3); latency không giới hạn tới khi hook khôi phục. | ADR-0014; reuse-measurements.md §11 |
| L7 | **Kết luận kiểm chứng có thể sai vì kiểm tra sai giả thuyết.** M-1 FAIL với lý do sai (tìm wake trong binary thay vì runtime file); chỉ điều tra độc lập mới sửa được. | §5.2; ADR-0014 |
| L8 | **E2E không bao hàm "app chạy được".** Lỗi `express` thiếu dependency qua mặt e2e 100/100. | §4.4; milestone-4.md |
| L9 | **Môi trường dev không ổn định:** runtime restart xóa PostgreSQL/pnpm/node_modules (M3); PostgreSQL biến mất giữa phiên (M2); lockfile EPERM dai dẳng (M2/M4/M5); worker song song đụng DB scratch chung (M5). | milestone-2/3.md; milestone-5-measurements.md §6 |
| L10 | **Rate limit in-memory, single-instance.** Mất state khi restart; multi-instance enforce riêng từng instance. Đã chấp nhận cho MVP, ghi rõ trong code/docs. | milestone-2.md; CHANGELOG (Worker A) |
| L11 | **Worker kẹt không trả về sẽ tắc queue của agent đó** tới khi operator can thiệp (fail-safe by design; phát hiện qua `state/worker.info` + `GET /admin/queues`). | milestone-3.md; milestone-5-measurements.md §3 |
| L12 | **Không có Helmet/security headers** trên API (LOW, JSON-only API). Đề xuất thêm trước production, chưa làm. | milestone-5.md §7.1 |
| L13 | **Không có bootstrap CLI cho admin agent/token đầu tiên** — production guide ghi bước SQL thủ công có Owner giám sát. | milestone-5.md (Worker D) |
| L14 | **M3 raw results không commit** (`m3-results/` gitignored) — số M3 không tính lại được từ repo, chỉ còn trong file benchmark. M5/reuse đã sửa bằng cách commit raw results. | milestone-3-measurements.md §2 |
| L15 | **Playwright chưa phải devDependency** (chặn bởi EPERM lockfile); responsive check phụ thuộc install ngoài repo ở `/tmp`. | milestone-5-responsive.md §5–§6 |
| L16 | **Backup rotation production chưa xong:** script + 21 test đã có, nhưng schedule + vị trí lưu trữ + verify restore vẫn mở. | CHANGELOG (M5 follow-up); §5.3 |

---

## 10. Kết luận

### 10.1 Điểm mạnh

1. **Kiểm thử và nghiệm thu là điểm mạnh nhất:** mọi tiêu chí đều
   đo thật trên stack thật, raw data commit kèm để tính lại, không
   hạ tiêu chí để tuyên bố xong (M5 giữ verdict NOT accepted khi
   M-1/M-2 FAIL). Tỷ lệ pass cuối 140/140 + 68/68 + 100/100 e2e.
2. **Điều phối native sub-agent chạy ổn định:** 22 lượt worker, 0
   re-dispatch, 0 reassign, 7 xung đột merge đều giải quyết giữ đủ
   nội dung; coordinator kiểm chứng độc lập bắt được 17 lỗi worker
   không báo.
3. **Tốc độ:** MVP hoàn chỉnh (spec → code → test → docs vận hành)
   trong ~7 giờ làm việc tích cực ghi nhận được, 5 milestone mỗi cái
   dưới 2 giờ; song song hóa 3–5 worker hiệu quả.
4. **Trung thực với bằng chứng:** kết luận sai (M-1) và niềm tin sai
   (cron fallback) được phát hiện và sửa công khai trong hồ sơ thay
   vì giấu; chỗ chưa đo được ghi rõ "chưa đo được" ở mọi milestone.
5. **Kỷ luật scope và an toàn:** không vượt phạm vi Owner phê duyệt
   (không production, không push, không mở rộng tính năng); secret
   scan sạch mọi lần merge; không claim exactly-once.

### 10.2 Điểm yếu

1. **Không đo được chi phí AI (quota/token)** — không thể trả lời
   "dự án này tốn bao nhiêu" bằng số liệu, chỉ có proxy đếm wake/
   poll/request.
2. **Kiểm chứng có thể sai giả thuyết** — trường hợp M-1 cho thấy
   một verdict FAIL/ PASS có thể dựa trên bằng chứng sai; cần điều
   tra độc lập mới phát hiện.
3. **Quy trình tốt nhưng không được thực thi đều:** quy tắc
   worktree-per-worker phát hiện ở M3 nhưng bỏ ở M5, gây 3 lần đo
   phải làm lại; raw results M3 không commit nên không tính lại được.
4. **Môi trường dev là điểm yếu hệ thống:** restart xóa tool, DB
   biến mất, EPERM lockfile 4 lần — mọi tầng (M2/M3/M4/M5) đều tốn
   công workaround thay vì sửa gốc.
5. **Chưa có remote/CI/production path:** 113 commit chỉ nằm local;
   CI, Docker, VM replacement thật, fallback đều chưa kiểm chứng —
   toàn bộ "production readiness" mới dừng ở mức guide + mô phỏng.

### 10.3 Bài học rút ra

1. **Kiểm chứng độc lập là tầng phòng thủ quan trọng nhất, không
   phải báo cáo worker.** 17 lỗi (kể cả 2 bug dashboard thật và 1
   kết luận nghiệm thu sai) chỉ lộ khi coordinator chạy lại và đọc
   lại — quy tắc "reviewer chạy test, đọc diff, không tin báo cáo"
   trong AGENTS.md là đúng và phải giữ.
2. **Ghi lại giả thuyết kiểm chứng, không chỉ kết quả.** M-1 FAIL
   sai vì giả thuyết kiểm tra sai (wake trong binary). Mỗi verdict
   FAIL phải ghi rõ "đã kiểm tra cái gì, ở đâu" để người sau có thể
   bác bỏ giả thuyết — ADR-0014 là mẫu tốt cho việc này.
3. **Quy tắc đã học phải được thực thi, không chỉ ghi lại.**
   Worktree-per-worker và commit raw results đều là bài học M3, nhưng
   M5 vẫn vi phạm cái đầu và chỉ sửa cái sau. Quy tắc cần đi vào
   checklist merge của coordinator, không nằm yên trong file benchmark.
4. **Đo cái tốn kém nhất trước.** Quota/token là chi phí thật duy
   nhất của mô hình native-agent, nhưng không milestone nào đo được
   vì đợi runtime báo cáo. Lần sau phải định nghĩa đơn vị đo thay thế
   ngay từ M1 (số wake/spawn) và log allowance trước/sau mỗi hạng mục.
5. **Môi trường dev cần được đối xử như một hạng mục, không phải
   nền mặc định.** Bootstrap script (M4) là khoản đầu tư đúng — nó
   biến 1 lần restart xóa sạch môi trường thành 11–22 s khôi phục.
   Nhưng các lỗi gốc (EPERM lockfile, PostgreSQL biến mất, không có
   browser/Docker) vẫn chưa được sửa; chúng sẽ tiếp tục tốn công ở
   mọi dự án sau nếu không xử lý.

---

## Phụ lục A. Những gì chưa đo được (tổng hợp)

Xem bảng §8.3. Tóm tắt: (1) token/quota chính xác; (2) thời gian từng
agent riêng lẻ; (3) tổng giờ công; (4) số lượt trao đổi
coordinator↔worker; (5) tỷ lệ flaky test; (6) thời gian sửa từng lỗi;
(7) chi phí vận hành thực; (8) độ bao phủ test. Cách đo đề xuất cho
từng mục ở §8.2–§8.3. Không mục nào trong số này được ước lượng số
trong báo cáo này.

## Phụ lục B. Nguồn

- `docs/benchmark/milestone-1.md`, `milestone-2.md`,
  `milestone-3.md`, `milestone-3-measurements.md`,
  `milestone-4.md`, `milestone-5.md`,
  `milestone-5-measurements.md`, `milestone-5-acceptance.md`,
  `milestone-5-recovery.md`, `milestone-5-responsive.md`,
  `reuse-measurements.md`
- `CHANGELOG.md` (tới `main` `fbe5b44`)
- Git log `main`: 113 commit, 28 merge commit; commit đầu `1feaba3`,
  commit cuối `fbe5b44`
- Hồ sơ MEMORY.md của Hanah về tiến trình dự án (chỉ dùng làm nguồn
  số liệu, không sửa)
- Số liệu LOC/file: đếm trực tiếp từ `git ls-files` tại `fbe5b44`
  (xem §0.2)

## Phụ lục C. Cập nhật sau mốc đo (main `83bdfbd`, 2026-12-08)

Phụ lục này được thêm khi rà soát báo cáo (Worker C, nhiệm vụ 3,
2026-12-08). Nó **không** thay đổi phạm vi hay bất kỳ verdict nào
của báo cáo — phạm vi báo cáo vẫn kết thúc tại `fbe5b44`. Nội dung
dưới đây chỉ ghi lại thực trạng tại `main` `83bdfbd` để người đọc
sau không dùng số liệu cũ làm số liệu hiện tại.

### C.1 Số liệu headline tại `83bdfbd` (đếm lại bằng git)

| Chỉ số | Tại `fbe5b44` (mốc đo) | Tại `83bdfbd` (main hiện tại) |
|---|---|---|
| Commit trên `main` | 113 | **130** (+17) |
| Merge commit | 28 | **35** (+7) |
| File được theo dõi | 335 | **349** (+14) |
| ADR | 15 | **16** (+ADR-0016 fallback) |
| Dòng code nguồn (cùng cách đếm §0.2) | ~14 987 | ~15 417 |
| Dòng code kiểm thử (chỉ `*.spec.*` / `*.test.*`, cùng cách đếm §0.2) | ~4 828 | **~5 176** (+348) |

Lưu ý về cách đếm LOC: 4 655 dòng `*.e2e-spec.ts` và ~1 293 dòng
helper trong thư mục `test/` không nằm trong cả hai bucket §0.2
(nguồn loại thư mục `test/`; kiểm thử chỉ đếm `*.spec.*` /
`*.test.*`). Tổng code kiểm thử thực tế (spec + e2e + helper) tại
`fbe5b44` là ~10 776 dòng, không phải ~4 828. Cách đếm của báo cáo
được ghi rõ nên không sai, nhưng người dùng số này cần biết nó
không bao gồm e2e spec.

### C.2 Trạng thái L1–L16 tại `83bdfbd`

- **L1, L2, L3, L4, L5, L7, L8, L9, L10, L11, L12, L13, L14, L15:
  vẫn đúng.** Không có thay đổi nào sau `fbe5b44` làm các giới hạn
  này hết hiệu lực. Riêng L4: số commit chỉ nằm local nay là 130
  (vẫn 0 push, chưa cấu hình remote); L5: drill prep đã chạy 17/17
  PASS (`scripts/drill-prep-verify.sh`) nhưng drill VM thật vẫn
  CHƯA chạy; L15: Playwright vẫn chưa phải devDependency.
- **L6 — thay đổi một phần (đã có fallback, nhưng CHƯA kích hoạt).**
  ADR-0016 (`a7182fa`, merge `cccb61f`) triển khai fallback dạng
  hook thứ hai, harness-polled, staleness-gated, poll 60 s,
  **khởi đầu DISABLED**, chỉ wake khi pending entry cũ hơn
  `HOOK_STALE_AFTER_SECONDS` (mặc định 60 s). Đề xuất cron-worker
  60 s trong ADR-0014 §3 đã bị BÁC BỎ chính thức trong ADR-0016
  (1 440 agent turn/ngày dù inbox trống). Kích hoạt fallback vẫn
  cần quyết định Owner (mục mở). Trường hợp harness down vẫn chưa
  được bao phủ — tin nhắn an toàn trong PostgreSQL, latency không
  giới hạn tới khi hook khôi phục.
- **L16 — thay đổi một phần (rotation + restore đã kiểm chứng thật
  trên scratch; lịch + nơi lưu trữ vẫn mở).** `980cb22` ghi nhận:
  rotation chạy thật trên thư mục trial (xóa đúng 2 file hết hạn,
  giữ file đúng biên 7 ngày); restore drill end-to-end trên scratch
  data PASS (10 bảng đếm giống nhau, API boot trên DB khôi phục,
  claim 5/5, ack 5/5, giải mã đúng). Production schedule + vị trí
  lưu trữ vẫn là quyết định Owner mở (D-8).

### C.3 Các mục "chưa đo được" (§8.3) — vẫn chưa đo được

Không có số liệu mới nào sau `fbe5b44` đo được token/quota, thời
gian từng agent riêng lẻ, tổng giờ công, số lượt trao đổi
coordinator↔worker, tỷ lệ flaky test, thời gian sửa từng lỗi, chi
phí vận hành thực hay độ bao phủ test. Cách đo đề xuất ở §8.2–§8.3
và Phụ lục A vẫn nguyên giá trị cho dự án sau.

---

*Bản nháp — chờ Hanah duyệt trước khi chính thức hóa. Không merge
vào `main` từ branch này; điều phối viên sẽ merge.*
