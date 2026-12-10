# Benchmark — Milestone 5: Failure Recovery (Worker C)

Số liệu đo được, không ước lượng. Đây là phần recovery của Worker C
trên branch `m5/recovery`; điều phối viên M5 gộp vào file chính
`docs/benchmark/milestone-5.md` (phần Performance của Worker B đã
có ở đó; file này tồn tại riêng vì `milestone-5.md` và
`milestone-5-measurements.md` đang thuộc về Worker B trên branch
`m5/performance` và chưa được merge).

- Branch: `m5/recovery`, từ `main` tại `fa35a36`.
- Thời gian: lần chạy sạch cuối 2026-12-08 03:37–03:44 UTC
  (10:37–10:44 +07).
- PostgreSQL: 16.16 (thật, local). DB scratch `kanso_relay_recov5`;
  restore target `kanso_relay_recov5_restore`; DB dev không động tới.
- Driver: `scripts/m5-recovery-verify.sh` (chạy lại được; exit 0 chỉ
  khi mọi scenario đều pass). Bản ghi đầy đủ (bằng chứng):
  `docs/recovery/runs/2026-12-08-m5-recovery.log`.
- Bài viết đầy đủ: `docs/recovery/recovery-verification.md` §1–§4.
- Test suites trên branch này, 2026-12-08: lint pass; build pass;
  unit `pnpm test` — shared 5/5, API 135/135, web 65/65; e2e
  `pnpm test:e2e` — 13 suites passed, 83 tests passed, 6 skipped,
  0 failed (PostgreSQL 16.16 thật).

## 1. Tiêu chí bắt buộc (a): native wake thật end-to-end — FAIL

**Sửa ngày 2026-12-08 (ADR-0014):** kết luận gốc ở mục này là sai.
Cơ chế wake thật tồn tại — đó là giao thức stdout của harness qua
`~/hooks/runtime/hatch_hook_runtime.sh` (hàm `wake()` in một dòng
`HATCH_HOOK_RESULT:{"decision":"wake",...}` rồi thoát, harness đọc
dòng đó và sinh worker); binary `hatch` không có subcommand wake
và cũng không cần có. Điều tra M5 đã tìm sai chỗ (subcommand trong
binary, hàm `wake` trong repo) và bỏ sót file runtime đã có sẵn.
**FAIL vẫn giữ nguyên, với lý do đúng:** chưa từng chứng minh wake
thật end-to-end vì chưa có hook definition nào được đăng ký (chuỗi
đầy đủ tin → hook → worker thật → đọc MCP inbox → ack chưa từng
chạy). Phía hook được kiểm chứng bằng runtime giả lập
(`apps/hook/sim-runtime.sh` → `apps/hook/sim-worker.sh`): 1 tin,
send→ack **430 ms** (gửi 1796701082100 ms → wake bắt đầu
1796701082354 ms → ack 1796701082530 ms), đọc qua MCP inbox, ack,
queue rỗng. Cơ chế vận hành là hook poll 10 s qua definition đã
đăng ký; **không có cron fallback 60 s** — cron đó chưa từng được
đăng ký và dù có cũng không đánh thức được worker (xem
`docs/deployment/hook.md` §5). Kiểm chứng end-to-end đang làm trong
task WAKE-REUSE-2026-12-08.

## 2. Tiêu chí bắt buộc (b): p95 độ trễ trong bối cảnh phục hồi — PASS

Độ trễ send→ack từng tin, hook `--loop` (poll 2 s trong harness),
sim worker với 200 ms công việc giả lập, 10 tin gửi liên tiếp,
1 batch:

| Lần chạy | n | p50 | p95 | max | thiếu |
|---|---|---|---|---|---|
| Burst, không tắc | 10 | 893 ms | **1.098 ms** | 1.162 ms | 0 |
| Sau restart API | 10 | 782 ms | **879 ms** | 962 ms | 0 |

Cả hai: 1 batch, 10/10 acked, 0 thiếu. Các lần chạy trước cùng
scenario: p95 838 / 840 / 917 ms không tắc; 1.178 / 1.354 /
1.688 ms sau restart (tải máy thay đổi — worker khác cùng chạy
trên VM). Tất cả ~1–2 s, xa trong ngưỡng A2 (median ≤ 30 s,
p95 ≤ 60 s). Phạm vi: worker giả lập, relay local, burst 10 tin.

## 3. Tiêu chí bắt buộc (c): phục hồi sau thay VM — PASS theo mô phỏng

Mô phỏng mất host + khôi phục một lệnh
(`scripts/m5-recovery-verify.sh` S3, lần chạy cuối
03:38:07–03:38:26 UTC):

- Seed 3 tin pending (pending=3); dừng API; dừng PostgreSQL
  (cluster `down`); xóa `node_modules`; dỡ `/usr/bin/pnpm`
  (trap khôi phục lại).
- `scripts/bootstrap-dev.sh` → exit 0 trong ~11 s: "pnpm not found
  — installing pnpm@9.15.4", "installed pnpm via npm -g",
  "OK: pnpm 9.15.4", cluster khởi động lại, role password reset,
  DB dev/test không động tới, `pnpm install --frozen-lockfile`
  (+861 packages), "OK: dev environment ready".
- Sau khôi phục: pending **3 == 3**; hook + sim worker gửi lại và
  ack đúng 3 ID đã seed (**0 mất, 0 thừa**); queue rỗng.

Chưa kiểm chứng: VM MỚI thật (host/disk/IP/TLS/secret store khác,
dữ liệu chỉ khôi phục từ backup). Cần một lần chạy trên host mới.

## 4. Backup / restore — PASS, retention PARTIAL

- `pg_dump` (18 tin, 4 claimed + chưa ack lúc dump): exit 0,
  41.604 bytes; restore vào database khác: exit 0.
- Row counts giống hệt: agents 2, agent_tokens 2, threads 1,
  thread_members 2, messages 18, queue_entries 18,
  processed_events 14, audit_logs 19.
- Checksum từng bảng giống hệt (md5 trên toàn bộ row text): agents
  `5bc38d22…`, threads `a08ccbc6…`, messages `6fd571f9…`,
  queue_entries `30f0d760…`, processed_events `d4dd177d…`.
- Batch claimed (4 entries) còn nguyên trạng thái `claimed` sau
  restore; ack sạch sau đó. Dump không chứa token plaintext (đã
  kiểm tra với cả hai token test).
- **PARTIAL — retention:** quy tắc backup 7 ngày là policy
  (`docs/recovery/backup-restore.md` §2) + hằng số
  `BACKUP_RETENTION_DAYS = 7`, nhưng hằng số không nơi nào dùng —
  không có job/script/cron xoay vòng. Purge theo TTL tin nhắn
  (7 ngày chưa ack / 24 giờ đã ack) thì có code thực thi
  (`RetentionService`) và được e2e suite bao phủ.

## 5. Kill / restart — tất cả PASS

| Scenario | Kết quả |
|---|---|
| S5: `kill -9` API giữa claim (2 claimed, chưa ack) → restart | Cùng batch ID, cả hai vẫn claimed; port đóng sau kill |
| S5: hết lease thật 300 s (wall-clock, không backdate) | Gửi lại đúng 2 ID, `attempt_count` 2, `processed_events` +2 (đúng 1 effect), queue rỗng |
| S6: restart PostgreSQL giữa xử lý (3 claimed) | Cùng batch ID, claimed=3 sau restart, ack sạch, queue rỗng |
| S7a: `kill -9` hook giữa wake (worker 8 s) | Worker mồ côi ack 1/1; lần chạy sau không wake trùng; queue rỗng |
| S7b: `kill -9` outbox giữa drain (3 spooled, proxy chậm) | 2 dòng còn trong `.processing`; drain khôi phục gửi +3 tin đúng 1 lần (dedup idempotency key); outbox rỗng; hook dọn dẹp ack batch 3 tin |

## 6. Tiêu chí acceptance (phạm vi worker này)

- **A7 — PASS.** Hết lease thật 300 s, gửi lại với đúng 1 effect
  (§5, S5).
- **A10 — PASS** (lần chạy VM thật còn mở). Kill/restart API,
  restart PG, mô phỏng mất môi trường — tất cả 0 mất (§3, §5).
- **A11 — PASS.** `messaging-queue-retention.e2e-spec.ts` pass
  trong `pnpm test:e2e` (13 suites, 83 passed, 6 skipped, 0
  failed); TTL 7 ngày / 24 giờ, purge interval 24 giờ.
- **A13 — PASS.** Kill giữa drain thật + khôi phục, đúng 1 lần
  (§5, S7b); cộng M3 `outbox.test.sh` (32 checks).

## 7. Bài học harness (cho lần chạy lại)

- Ghi PID thật của API (`exec` trong `start_api`); PID subshell
  làm `kill -9` xong node vẫn chạy.
- Không bao giờ mô phỏng "thiếu tool" bằng shim PATH che thư mục
  chứa target cài lại — cài lại thành công nhưng vẫn vô hình.
  Dỡ binary thật sang chỗ khác (có trap khôi phục).
- `command -v` trong bash trả về đường dẫn đã hash; sau khi dỡ
  binary, hash nói dối. Tin log của process mới, không tin check.
- Chặn các PASS rỗng (count rỗng, batch ID rỗng, bằng nhau của
  hai giá trị rỗng).
- Entry được requeue mang backoff retry +10 s — poll hook ~40 s
  sau khi lease hết, đừng check một lần.
- Test outbox phải gửi với tư cách sender, không thì tin rơi vào
  queue của agent khác và ack dọn dẹp thành rỗng tuếch.
