# Benchmark — Milestone 3: Native Integration

Số liệu đo được, không ước lượng. Thời gian theo Asia/Ho_Chi_Minh (+07).
Trạng thái file này: **hoàn chỉnh** — M3 xong, tất cả tiêu chí nghiệm
thu M3 đã đo thật và đạt (xem "Kết quả nghiệm thu M3" bên dưới).

## Tổng quan

- Bắt đầu M3: 2026-12-07 23:43.
- Worker A (hook thật) xong: 2026-12-08 00:14.
- Worker B (outbox + renewal + recovery) xong: 2026-12-08 00:24.
- Worker C PHA 1 (harness + test-env) xong: 2026-12-08 00:10.
- Merge A+B vào main: 2026-12-08 00:2x (merge commit 6e2fff0).
- Worker C PHA 2 (chạy thật): 2026-12-08 00:30–01:27.
- Merge C vào main: 2026-12-08 (merge commit 7ce8f0a).
- Kết thúc M3: 2026-12-08 (kiểm chứng cuối + tổng hợp xong).

## Sub-agent

- Coordinator M3: 1 (điều phối, merge, kiểm chứng).
- Worker A (`m3/hook-wake`): hook thật, batch, serialisation, fallback.
- Worker B (`m3/outbox-recovery`): outbox, lease renewal, recovery, allowlist admin.
- Worker C (`m3/e2e-measurement`): harness e2e + đo độ trễ/quota + burst (PHA 1 xong, PHA 2 sau merge).
- Tổng số worker: 3 (A và B song song; C pha 1 song song, pha 2 sau merge A+B).

## Kiểm thử (đã kiểm chứng bởi coordinator sau merge — xem mục "Kiểm chứng sau merge")

### Worker A (worktree riêng, branch m3/hook-wake)

- `hook.test.sh`: 37/37 pass (stub relay).
- `hook.live-test.sh`: 14/14 pass (API thật).
- Lint: 0 error, 0 warning. Build: pass. Unit: 126/126.
- E2E (DB riêng `kanso_relay_test_m3hook`, `--runInBand`): 50/50.

### Worker B (worktree riêng, branch m3/outbox-recovery)

- Lint: 0 error, 0 warning. Build: pass.
- Unit: 15 suites, 135/135 pass (M2: 126 — thêm 9 test mới).
- E2E (`--runInBand`, DB riêng): 5 suites, 59/59 pass (50 M2 + 9 mới).
- Hook tests: renew 8/8, outbox 32/32, hook 15/15.
- Migration `20261207233000-RenewalCount`: apply → revert → re-apply
  thành công trên DB scratch `kanso_relay_migtest`.

### Worker C PHA 1 (worktree riêng, branch m3/e2e-measurement)

- Lint: 0 error, 0 warning. Build: pass. Typecheck: pass.
- Unit: 126/126 (bằng M2, không regression).
- E2E: 8 passed, 1 skipped; 55 passed, 3 skipped (M2 50/50 + M3 mới
  5/5; 3 skipped là A10/A13/hook-recovery chờ PHA 2).
- `pnpm test:e2e` chạy giống hệt nhau từ shell sạch và shell rò rỉ
  dev `DATABASE_URL` (đã sửa điểm yếu test-env M2).
- Số liệu smoke (fast mode — chỉ kiểm tra cơ chế, KHÔNG phải bằng
  chứng nghiệm thu): latency N=3 median send→wake 80 ms, p95 94 ms;
  burst 5 trong 153 ms → đúng 1 wake; idle 3 polls → 0 wakes
  (mỗi poll 11–59 ms, Bash-only); A6 12/12 đúng một hiệu ứng, 0 mất,
  0 trùng; A7 crash trước ack → requeue → giao lại đúng 1 hiệu ứng
  (lease fast-forward bằng backdate `leased_until`, không phải lease
  300 s thật). Real mode: `measure-latency.sh 3` median send→wake
  8911 ms, p95 9596 ms; burst real mode 5 trong 680 ms → 1 wake.
  Chi tiết: `docs/benchmark/milestone-3-measurements.md` (branch C).

## Kết quả nghiệm thu M3 (đo thật, PHA 2 của Worker C, tất cả ĐẠT)

Chạy thật trên hook thật + outbox thật, PostgreSQL 16.15 thật,
`M3_REAL_MODE=1`, hook `--loop` theo đúng cadence 10 giây production.
Chi tiết đầy đủ: `docs/benchmark/milestone-3-measurements.md`.

| Tiêu chí | Kết quả đo | Ngưỡng | Kết luận |
|---|---|---|---|
| A1 idle 10 phút | 60 polls, 0 wakes trong 603134 ms | 0 wakes | ĐẠT |
| A2 độ trễ, N=10 | send→wake median 9975 ms, p95 10180 ms (min 9713, max 10180 ms) | median ≤ 30 s, p95 ≤ 60 s | ĐẠT |
| A3 burst, worker cuối | last send→wake 9986 ms | ≤ 180 s | ĐẠT |
| A4 burst 5 tin | 5 tin trong 233 ms → đúng 1 wake (count 5) | đúng 1 wake | ĐẠT |
| A6 12 tin duy nhất | 1 wake, 12 claimed, 12 acked, re-claim 0, re-ack 12 missing, 12 processed_events, 0 mất, 0 trùng | mỗi tin đúng 1 hiệu ứng | ĐẠT |
| A7 crash trước ack, lease 300 s thật | requeued 1, re-delivered 1, đúng 1 effect | đúng 1 hiệu ứng | ĐẠT |
| A13 outbox | relay chết → 3 spool → relay sống lại → 3 gửi đúng 1 lần, drain lần 2 gửi 0 | 3/3 đúng 1 lần | ĐẠT |
| A10 SIGKILL + restart API | 3 pending trước kill, 3 pending sau restart, 3 acked qua process mới, 0 mất | 0 mất | ĐẠT |
| FR-W5 hook restart | 1 wake trước stop, 2 sau restart cùng base dir, tin mới giao lại ở poll sau, 0 wake trùng cho tin đã ack | không trùng/mất | ĐẠT |

Lưu ý về số latency: phân phối chặt (~9,7–10,2 s) vì run gửi tuần
tự — mỗi tin chờ gần trọn 1 chu kỳ poll 10 giây. Độ trễ đo được
chủ yếu là cadence poll (0–10 s trong production), còn cách xa
ngưỡng 30 s / 60 s. Quota/token: không đo được (runtime không báo
theo lần chạy) — chỉ đếm poll/wake/request; idle 10 phút = 60 polls
Bash + curl, 0 wakes, 0 worker start (worker start là thứ duy nhất
tốn token trong thiết kế này).

## Kiểm chứng sau merge

Coordinator chạy trên `main` sau merge (commit `60827f0`, gồm cả
CHANGELOG + benchmark này):

- Lint: 0 error, 0 warning. Build (shared + api + web): pass, 0 error.
- Unit: 15 suites, 135/135 pass.
- Hook tests: hook 37/37, renew 8/8, outbox 32/32.
- E2E (`--runInBand`, DB riêng `kanso_relay_test_m3main`): 5 suites,
  59/59 pass (50 M2 + 9 mới của Worker B). Chưa gồm spec e2e M3 của
  Worker C (nằm trên branch `m3/e2e-measurement`, chạy ở PHA 2).

Kiểm chứng cuối trên `main` sau khi merge C (commit `7ce8f0a` +
tổng hợp tài liệu): lint 0 lỗi; build pass; unit 135/135; e2e 67/67
(10 suites, 0 skipped, shell sạch); hook 37/37, renew 8/8, outbox
32/32. Lưu ý môi trường: runtime restart đã xóa PostgreSQL +
pnpm + node_modules + worktree /tmp — coordinator cài lại
PostgreSQL 16.15, tạo lại role kanso_relay (CREATEDB) + DB dev,
cài lại pnpm 9.15.4, chạy lại toàn bộ kiểm chứng từ đầu.

## Review / sửa lỗi

1. Merge B vào main xung đột 1 file duy nhất: `apps/hook/README.md`
   (cả A và B đều sửa) — coordinator giải quyết bằng cách giữ cả hai
   phần: mục Lease renewal heartbeat + Sender-side outbox của B, rồi
   mục Serialisation của A; bỏ heading "Trạng thái" thừa của B (mục
   Trạng thái thật nằm cuối file).
2. Fast-forward branch `m3/outbox-recovery`: Worker B sửa 1 defect
   trên detached HEAD trong worktree (`2ab7259` — e2e spec import
   `./test-env` là helper chưa commit của Worker C, fail khi checkout
   sạch; đã sửa bằng cách inline env setup như suite M2). Coordinator
   kiểm tra parent = `e2415da` và chỉ chạm 1 file, rồi fast-forward
   branch lên `2ab7259` trước khi merge.
3. Lần chạy e2e kiểm chứng đầu của coordinator trên branch B fail
   58/59: lỗi của coordinator — chạy không có `--runInBand` nên các
   suite đụng nhau trên DB scratch chung (đúng cảnh báo trong
   `test-db.ts` và benchmark M2). Chạy lại với `--runInBand` → 59/59.
   Bài học: e2e luôn chạy `--runInBand` + `TEST_DATABASE_NAME` riêng
   khi chạy song song.
4. Worktree-per-worker: checkout chung bị đụng độ giữa các worker
   song song (B checkout branch làm hỏng 2 lần chạy e2e của C; file
   test của C xuất hiện/biến mất dưới chân B gây import sai). A, B, C
   đều chuyển sang worktree riêng. Quy tắc này cần giữ cho M4–M5.

## Quyết định đã chốt trong M3

- Serialisation (ADR-0011): wake đồng bộ + flock độc quyền suốt chu
  kỳ + defer-claim; không hàng đợi pending local.
- Fallback polling (ADR-0011): 60 giây (cron `* * * * *`).
- Seen TTL 240 s < lease 300 s (ADR-0011).
- Lease renewal (ADR-0012): `POST /queue/renew`, +300 s/lần, tối đa
  10 lần/claim; heartbeat `renew.sh` mỗi 150 s trong lúc worker chạy.

## Hạn chế / rủi ro đã ghi nhận

- Wake qua hàm `wake` của Hatch runtime chưa kiểm chứng end-to-end
  (M5). Nếu `wake` trả về ngay, serialisation suy yếu.
- Worker bị kẹt không trả về sẽ tắc hàng đợi của agent đó tới khi
  operator can thiệp (cố tình fail-safe; phát hiện qua
  `state/worker.info` + `GET /admin/queues`).
- Chưa kiểm chứng: chờ lease 300 s thật bằng wall-clock (đã backdate
  thay thế), thay VM (M5), restart PostgreSQL, kill giữa chu kỳ
  poll/drain, backup restore.
- Token/quota: không đo được (runtime không báo theo lần chạy) — chỉ
  đếm số poll/wake/request, không ước lượng token.
- `test-db.ts` có password mặc định là chuỗi rỗng (`?? ''`) nên e2e
  cần `TEST_DATABASE_PASSWORD`/`DATABASE_PASSWORD` trong shell env
  (không có → lỗi SASL). Worker B đã báo; chưa sửa — ghi lại để xử
  lý như một hạng mục riêng nếu cần.
