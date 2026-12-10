# Benchmark — Milestone 2: Core Messaging

Số liệu đo được, không ước lượng. Thời gian theo Asia/Ho_Chi_Minh (+07).

## Tổng quan

- Bắt đầu M2: 2026-12-07 22:14.
- Worker A (auth) xong: 2026-12-07 22:31 (17 phút).
- Worker B (messaging) xong: 2026-12-07 22:43 (29 phút, chạy song song với A).
- Merge + wiring (coordinator): xong cùng buổi tối 2026-12-07 (xem git log).
- Worker C (REST + MCP) xong: 2026-12-07 23:35.
- Kết thúc M2: 2026-12-07 23:39 (merge cuối + kiểm chứng xong).
- Tổng thời gian M2: 22:14–23:39 (~1 giờ 25 phút).

## Sub-agent

- Coordinator M2: 1 (điều phối, merge, nối dây, kiểm chứng).
- Worker A (`m2/auth`): auth, agents, tokens, audit, policy/allowlist, rate limit.
- Worker B (`m2/messaging`): crypto, messaging, queue, retention.
- Worker C (`m2/mcp-rest`): REST controllers + MCP endpoint.
- Tổng số worker: 3 (A và B song song; C sau khi merge A+B).

## Kiểm thử (đã kiểm chứng bởi coordinator trên main sau merge)

- Unit test API: 15 suites, 126/126 pass (91 sau merge A+B + 35 mới của Worker C: error mapping, controllers, MCP dispatch, health, body-parser).
- E2E (PostgreSQL 16.15 thật, DB scratch `kanso_relay_test`, `--runInBand`): 4 suites, 50/50 pass — app.e2e 1/1, auth-m2 19/19, messaging-queue-retention 15/15, rest-mcp 15/15 (luồng đầy đủ REST + MCP JSON-RPC: admin→agent→token→DM→queue→claim→ack lần 2→missing→duplicate→group 3 thành viên→revoke/rotate→break-glass→rate limit 429→MCP initialize/tools/send/inbox/ack).
- Migration trên DB scratch: Init + Allowlist apply thành công; Allowlist revert thành công; re-apply thành công; đủ 9 bảng + bảng migrations.
- Lint: 0 error, 0 warning. Typecheck: pass. Build (shared + api + web): pass.
- Quét secret trên diff: sạch (chỉ token giả `kr_abcdef…` làm test case âm tính; mật khẩu DB test lấy từ env).

## Review / sửa lỗi

- Vòng review coordinator: 2 vòng (merge + wiring A/B; merge + kiểm chứng C) với các mục sửa sau:
  1. Xung đột merge duy nhất: `CHANGELOG.md` (cả hai worker thêm mục Unreleased) — giữ cả hai.
  2. Nối `PortsModule` sang service thật của Worker A; xóa allow-all policy default và audit/agent stand-in; thêm `AgentsService.findByHandle/findById/findByIds`.
  3. `apps/api` thêm dependency `@kanso-relay/shared` (`workspace:*`); xóa 2 file mirror constants; thêm 8 hằng số còn thiếu vào shared.
  4. `CryptoService` chuyển sang lazy key resolution (constructor không throw khi thiếu `MASTER_KEY` — trước đó làm `AppModule` không boot được, hỏng e2e `/health` và CI); encrypt/decrypt vẫn throw khi key thiếu/sai.
  5. `test-db.ts`: thêm `AllowlistEntry` + migration Allowlist vào `TEST_ENTITIES`/`TEST_MIGRATIONS` (Worker B thiếu).
  6. Khôi phục mật khẩu role `kanso_relay` về giá trị dev trong `.env.example` (đã bị đổi trong lúc hai worker làm song song).
  7. Worker C sửa bug group-ack 500 trong `QueueService.applyAck` (UNIQUE `(messageId, handler)` vi phạm khi recipient thứ hai ack cùng tin nhóm — chỉ ghi handler event một lần mỗi message; idempotency theo agent vẫn do `eventId` bảo đảm).
  8. Suite `rest-mcp.e2e-spec` fail 14/15 trên máy coordinator vì `DATABASE_URL` rò rỉ từ shell làm `DatabaseModule` bỏ qua scratch DB (DB dev không có bảng → 500): sửa bằng cách xóa `DATABASE_URL` trong suite và khôi phục ở `afterAll`; đồng thời chuẩn hóa fallback mật khẩu test về `kanso_relay_dev_password` theo `.env.example` (hai suite dùng `kanso_relay_dev` đã lệch).
- Lỗi do coordinator tự tìm ra (worker không báo): 4, 5, 6, 8 ở trên.

## Hạn chế / rủi ro đã ghi nhận

- `pnpm install` trên VM này không ghi được lockfile/`node_modules/.modules.yaml` (overlay FS từ chối `chown`, lỗi EPERM) — entry `@kanso-relay/shared` trong `pnpm-lock.yaml` được thêm bằng tay theo format `link:../../packages/shared`; entry SDK 1.32.2 + zod 4.6.7 do `pnpm install` sinh ra (+115 dòng lockfile). `pnpm install --frozen-lockfile` báo "Already up to date" (lockfile được chấp nhận). CI trên GitHub Actions không bị ảnh hưởng.
- PostgreSQL trên VM đã biến mất một lần giữa phiên Worker C (cùng lúc `pnpm` mất khỏi PATH) — Worker C đã cài lại PostgreSQL 16.15 từ apt cache và tạo lại role/DB. Môi trường dev local không ổn định bằng CI; ghi nhận để theo dõi.
- Rate limit in-memory, single-instance (mất state khi restart). Ghi rõ trong code + rest.md + CHANGELOG.
- Hai suite e2e dùng chung DB scratch `kanso_relay_test` nên KHÔNG được chạy song song — luôn dùng `--runInBand`. Ngoài ra `DATABASE_URL` rò rỉ từ shell sẽ phá suite rest-mcp (đã sửa bằng cách xóa trong suite).
- `attemptCount` đếm theo claim (tăng 1 lần/claim); chưa có lease renewal (heartbeat) — spec FR-M4 có nhắc nhưng M2 không yêu cầu; để M3 quyết.
- Quota/token tiêu hao: không đo được (runtime không báo theo từng lần chạy) nên không ghi số.
- Khác biệt so với contract (đã ghi trong docs + CHANGELOG): không có tombstone row cho break-glass purge (audit row là bản ghi bền); không có HTTP 400 (mọi lỗi input → 422); unknown MCP tool → JSON-RPC `-32601` + HTTP 200; limit vượt 100 được clamp về 100; MCP trả JSON thuần (`enableJsonResponse`); JSON body limit 1 MB; admin token trên MCP chỉ được gọi `whoami`; allowlist admin REST endpoints chưa nối dây (để lại).
