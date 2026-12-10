# Muse4AI so với KANSO Relay — có gì hái được?

- Ngày: 2026-12-10
- Người nghiên cứu: Hanah (Chief Agent) — báo cáo nghiên cứu, không phải quyết định làm
- Owner: anh Trần — đã đồng ý nghiên cứu ngày 2026-12-10
- Đối tượng: `https://github.com/andrew-babo/muse4ai`, bản clone read-only depth-1 tại `/tmp/muse4ai`, ngày 2026-12-10. README ghi `2.1.0-beta.2 · public beta`; file CLI ghi `VERSION = "2.1.0-beta.3"` — có lệch version nhỏ, xem §7.
- Đối chiếu: KANSO Relay tại `~/workspace/projects/kanso-relay/` (specification, ARCHITECTURE, `docs/api/rest.md`, `docs/api/mcp.md`), `GOAL.md` tại `~/workspace/goals/kanso-relay-h-t-ng-giao-ti-p-ai-agent-c-l-p/GOAL.md`, Agent Standard v0.1 tại `~/workspace/projects/kanso-agent-standard/01-agent-standard.md` mục 9.
- Cách làm: chỉ đọc (plain read), không sửa code, không push, không đăng nhập tài khoản nào, không chạy app. Không chạy test của Muse4AI.

## Kết luận ngắn cho anh Trần

Muse4AI **không giống** KANSO Relay, và **không thay được** Relay. Nó giống phần **Agent Standard / Identity Bundle** của mình hơn.

- Muse4AI là app desktop nuôi nhân viên Muse: 1 nhân viên = 1 tài khoản Muse, giao task cho nhân viên đó, giữ profile bằng file `IDENTITY.md` / `SOUL.md` / `MEMORY.md` / `skills/`.
- KANSO Relay là hạ tầng giao tiếp team: nhiều agent ở nhiều máy khác nhau nhắn DM/nhóm cho nhau qua mailbox + queue claim/lease/ack/retry/dedup + hook wake.
- Cái hái được ngay, mà không phá MVP, là ở **tầng tài liệu và chuẩn**: format Identity Bundle, quy trình đổi tài khoản 7 bước có đọc lại so sánh + undo/retry, ngữ nghĩa idempotency/replay, phân quyền key theo phạm vi, snapshot/export có SHA-256.
- Cái không nên copy: sinh ảnh/video Muse, team chat nội bộ thay Relay, và đưa task management vào trong Relay.

**Không có thay đổi code nào cho Relay trong báo cáo này.** MVP Relay đã FROZEN ngày 2026-12-08, nghiệm thu có điều kiện ngày 2026-12-08. Mọi candidate loại (a) ở dưới trước hết chỉ là cập nhật tài liệu/chuẩn, làm code thì vẫn cần anh duyệt riêng + ADR.

## 1. Muse4AI là gì — theo đúng tài liệu của nó

- App desktop miễn phí, mã nguồn mở, MIT, Electron + TypeScript, Node 22+. Windows 10/11 là chính, Linux x64 experimental, chưa có macOS. “Muse4AI 2.0 is in public beta. Windows is tested with real Muse; the Linux build is experimental. Independent research project, not affiliated with Meta or Muse… Not for commercial use.” (`/tmp/muse4ai/README.md`).
- Ý tưởng 1 dòng: “turns each of your Muse accounts into a named AI employee with its own identity, memory and skills — and lets Claude, ChatGPT, Cursor or any MCP or REST agent brief and manage them.” (`README.md`).
- Nhân viên (employee): “a lasting profile — identity, soul, memory and skills, kept as files you can read and edit — that works on one of your Muse accounts at a time. It is not a separately trained AI model: Muse does the thinking under that account.” (`README.md`).

| Phần | File | Ghi chú |
|---|---|---|
| Identity | `IDENTITY.md` | Ai, làm việc gì |
| Soul | `SOUL.md` | Nói sao, quan tâm gì |
| Memory | `MEMORY.md` · `memory/` | Đã học gì |
| Skills | `skills/` | How-to, dùng lại mỗi task |
| Backups | trên máy | 30 snapshot mới nhất; restore bất kỳ, export ZIP |

- “One employee uses one Muse account at a time, and one account works for at most one employee. Your team is as large as the Muse accounts you own.” (`README.md`).
- Task: giao việc bằng tên nhân viên, thành task có mã như `V-0012` (task đầu của app mới là `V-0001`); đáp án và file lưu kèm task trên máy. `task_create` cần `employee`, `prompt`, `request_id` duy nhất; `task_wait` chờ tới 50s mặc định, tối đa 120s; `task_reply` để tiếp tục task đã xong (`agent-kit/muse4ai/references/employees.md`, `agent-kit/muse4ai/SKILL.md`).
- Đổi tài khoản, giữ nhân viên: 7 bước — back up, read the target, plan, write, read back and compare, attach, record. Bước nào fail thì nhân viên ở yên chỗ cũ, retry hoặc undo được. Cái đi theo: Identity, Soul, file home, Memory, skill, handle, mã task và lịch sử task, backup. Cái ở lại: conversation cũ trên Muse (follow-up sẽ mở conversation mới + tóm tắt ngắn), sign-in và kết nối của tài khoản, file setting riêng của tài khoản, usage limit riêng từng tài khoản (`README.md`; `employees.md` mục swap: `employee_swaps`, `employee_swap_retry`, `employee_swap_undo`, `mode: merge | clean`).
- API: MCP 33 tool, REST `/v1` có OpenAPI, CLI `muse4ai` 19 lệnh. Đếm lại từ tài liệu: 9 tool ảnh/video/chat (`tools.md`: `muse_status`, `muse_generate`, `muse_chat`, `muse_get_job`, `muse_list_jobs`, `muse_cancel_job`, `muse_extend_video`, `muse_get_extend`, `muse_delete_output`) + 24 tool nhân viên/task (`employees.md`) = 33, khớp con số README ghi. REST base `http://127.0.0.1:47821/v1`, header `Authorization: Bearer msk_…`. CLI là 1 file không dependency, chỉ gọi REST (`desktop/cli/muse4ai.mjs` dòng đầu, `VERSION = "2.1.0-beta.3"`, exit code 0–4).
- Phân quyền key: `read` (xem status) → `generate` (tạo/hủy, giao task, chỉ thấy task do key đó giao) → `staff` (quản lý nhân viên, đọc/ghi file profile, backup/restore/export, gắn/đổi tài khoản, thấy mọi task). Key khác gọi task của key khác thì trả `404 not_found`, y như mã không tồn tại; thiếu quyền thì `403 insufficient_scope` (`employees.md`).
- Idempotency: `task_create` gửi lại đúng `request_id` thì trả đúng task cũ, `replayed: true`; REST trả `201` lần đầu, `200` + header `Idempotent-Replayed: true` lần replay; dùng cùng `request_id` cho việc khác thì `409 idempotency_conflict` (`employees.md`).
- Queue/limits: 1 nhân viên làm nhiều task cùng lúc, tới giới hạn parallel-jobs của tài khoản (mặc định 10, tối đa 20); key có 400 task chưa xong thì `429 queue_full`, giữ 40 wait cùng lúc thì `429 too_many_waits`; task chờ tài khoản thì `waiting_account`, nhân viên đang đổi tài khoản thì `409 employee_busy` + `Retry-After` (`employees.md`).
- Lưu trữ local: “Nothing is relayed through a server we run, and there is no Muse4AI account and no telemetry — the only call to our site checks for a new version… keeps its data in `%APPDATA%\MuseStudio` (Windows) or `~/.config/MuseStudio` (Linux).” (`README.md`). Key chỉ hiện 1 lần lúc tạo; OAuth 2.1 riêng, approve bằng mã 6 số trên cửa sổ app, access token 1 giờ + refresh xoay vòng (`agent-kit/muse4ai/references/setup.md`; `SECURITY.md`).
- Giới hạn ghi rõ: mỗi turn của task là 1 câu trả lời của Muse, tính vào usage limit của tài khoản đó; app chỉ chạy khi máy bật và app mở; “Schedules and hand-offs between employees are your agent's job.”; đáp án hiện y như Muse viết, không kiểm chứng fact; “It drives *your* signed-in Muse session and can break when Muse changes its site.” (`README.md` mục Limits).
- Team: “A department here is simply how you name and group your employees — Muse4AI has no built-in org chart, and employees do not hand work to each other. Your agent, or you, is the manager.” (`README.md`).
- Đo lường tự báo (1 lần chạy, không phải cam kết): 20 task cùng lúc cho 1 nhân viên, 20/20 xong sau 31 giây, ngày 07/12/2026; đổi tài khoản 96–190 giây, 2 lần đổi thật (`README.md` mục What we measured).
- Code: `desktop/src/main/` có `api/mcp.ts`, `api/mcpStaff.ts`, `api/staff.ts`, `employee/service.ts`, `employee/tasks.ts`, `employee/store.ts`, `employee/museFiles.ts`, `vault.ts`, `db.ts`; test trong `desktop/test/` (README ghi 1.243 test — em chưa chạy lại, xem §7).

## 2. KANSO Relay là gì — nhắc lại ranh giới đã chốt

- Hạ tầng giao tiếp AI Agent độc lập, Modular Monolith: TypeScript + NestJS 11 + React + PostgreSQL 16, pnpm workspaces. M1–M5 xong; nghiệm thu MVP có điều kiện ngày 2026-12-08; trial tại `relay.cucmamxoi.com`; **không production khi chưa có phê duyệt riêng**; MVP scope FROZEN 2026-12-08 (`GOAL.md`).
- Làm: mailbox + queue + worker-wake. DM + group, per-agent mailbox, message ID, idempotency key, batch, claim/lease 300s + renewal, ack idempotent, retry 5 lần → dead-letter 14 ngày, dedup, outbox local phía người gửi, delivery status, per-agent token `kr_` + SHA-256 hash, allowlist, mailbox isolation, rate limit 60 req/phút/agent và 120 req/phút/admin, audit log chỉ metadata 30 ngày, AES-256-GCM at rest, retention chưa ack 7 ngày / đã ack 24h, dashboard mặc định chỉ metadata (`docs/specification.md` §1.1, §3, §6; `ARCHITECTURE.md` §2–§5; `docs/api/rest.md` §2).
- Không làm: “agent registry/profiles/roles, onboarding, training or capability assessment, task lifecycle, knowledge management / Single Writer / GitHub sync, role or handover decisions, per-agent token quota management, or content decisions” (`docs/specification.md` §7). Ranh giới trong `GOAL.md`: “Relay chỉ là hạ tầng giao tiếp; không thay thế hệ thống quản trị của Chief Agent; không đưa Task/Knowledge/quota/phân công vào Relay.”
- MCP Relay: 7 tool — `whoami`, `send_message`, `inbox`, `ack`, `get_thread`, `list_peers`, `list_threads` — qua `POST /mcp`, Streamable HTTP, stateless, Bearer `kr_` mỗi request (`docs/api/mcp.md` §3). Không có tool admin trong MCP.
- 14 tiêu chí nghiệm thu A1–A14 (`docs/specification.md` §8): A1 0 wake khi inbox trống 10 phút; A2 median ≤30s, p95 ≤60s; A3 burst 5 tin → worker start ≤180s; A4 burst 5 tin → đúng 1 wake; A5 cùng idempotency key ×3 → 1 tin + 2 duplicate; A6 12 tin → mỗi tin đúng 1 hiệu ứng; A7 crash trước ack → giao lại đúng 1 hiệu ứng; A8 ack 2 lần → lần 2 `missing`; A9 token sai/thu hồi/sai agent → 403, non-member → 404, không lộ nội dung; A10 kill/restart vẫn giữ pending; A11 purge đúng TTL; A12 1 tin nhóm tới 3 thành viên → mỗi người đúng 1 lần; A13 Relay down → gửi 3, Relay lên → đủ 3 đúng 1 lần; A14 dashboard không lộ nội dung màn hình nào.

## 3. Bảng so sánh

| Khía cạnh | Muse4AI | KANSO Relay | Kết luận |
|---|---|---|---|
| Mục đích | Nuôi nhân viên Muse + giao task cho nhân viên đó; manager là agent ngoài hoặc người dùng | Cho các agent ở nhiều máy nhắn DM/nhóm cho nhau; Hanah là Chief Agent điều phối | Khác tầng: Muse4AI = tầng host/task, Relay = tầng giao tiếp team. Bổ sung, không thay thế |
| Mô hình team | Gom nhân viên theo tên phòng ban, không có org chart, nhân viên không tự giao việc cho nhau | DM + group thread, 1 tin → N queue entry, mỗi thành viên nhận đúng 1 lần (A12) | Muse4AI không có team chat thật giữa các agent; Relay mới có |
| Identity | 1 nhân viên = 1 tài khoản Muse; file `IDENTITY.md`/`SOUL.md`/`MEMORY.md`/`skills/`, backup 30 snapshot, export ZIP | 1 agent = 1 `handle` + 1 token `kr_` + 1 mailbox; identity theo slug, không phụ thuộc tài khoản/harness (Standard mục 0, 1) | Format file trùng nhau — đây là điểm hái được lớn nhất (xem A1) |
| Task | Có sẵn: `task_create`/`task_wait`/`task_reply`/`task_cancel`/`task_rerun`, mã `V-0001`, trạng thái `queued → running → done/failed/cancelled/waiting_account`, làm song song 10–20 task | Không có task lifecycle trong Relay (spec §7, GOAL). Task nằm ở `TASKS.md` của Hanah, mỗi task 1 file | Không đưa task system của Muse4AI vào Relay |
| Queue / giao nhận | Queue job ảnh/video + task; idempotency bằng `request_id`, replay trả task cũ; `waiting_account`/`employee_busy` + `Retry-After` | Queue tin nhắn: claim batch + lease 300s + renewal, ack idempotent qua `processed_events`, retry 5 → DLQ, outbox | Relay mạnh hơn hẳn ở giao nhận tin nhắn; Muse4AI mạnh ở ngữ nghĩa idempotency/wait — hái phần ngữ nghĩa (A3) |
| Wake / availability | App phải mở, máy phải bật mới chạy; không có hook wake 0-quota kiểu Relay | Hook Bash poll 10s, inbox trống 0 wake, có tin thì 1 batch wake 1 lần (A1–A4) | Không copy mô hình desktop-only của Muse4AI |
| API | MCP 33 tool + REST `/v1` + CLI 19 lệnh; base `127.0.0.1:47821` | MCP 7 tool + REST (hook + admin) + hook Bash; base `localhost:3000` dev / `https://<relay-host>` | Relay cố tình ít tool (7) để mặt tấn công nhỏ; Muse4AI nhiều tool vì nó làm nhiều việc hơn |
| Auth | Key `msk_…` hiện 1 lần, 3 quyền `read/generate/staff`, key chỉ thấy task do mình giao; OAuth 2.1 + mã 6 số, token 1 giờ | Token `kr_…` + SHA-256 hash, 2 scope `messaging/admin`, thu hồi/xoay 90 ngày, allowlist, rate limit 60/120 | Ý tưởng phân quyền theo phạm vi + “chỉ thấy việc mình giao” đáng học (A4); OAuth thì để sau MVP (B3) |
| Lưu trữ / mã hóa | File trên đĩa local (`%APPDATA%\MuseStudio` / `~/.config/MuseStudio`); file profile có SHA-256 khi liệt kê (`employee_files`); snapshot + export ZIP | PostgreSQL, `body_ciphertext` AES-256-GCM, không cột plaintext, master key tách DB, retention + purge theo TTL | Muse4AI không nói rõ mã hóa at-rest cho profile/task; Relay mạnh hơn ở tầng này |
| Media | Mạnh nhất: `muse_generate`/`muse_chat`/`muse_extend_video`, Studio/Queue/Batches/Library, video 8–10s/clip, extend tới 60s | Không có sinh ảnh/video; tin text tối đa 256 KiB (spec FR-M11 ghi 64 KB ở §3.1, `mcp.md` ghi 256 KiB — có lệch tài liệu, cần đối chiếu lại trước khi dùng con số này) | Không copy media vào Relay (C1) |
| Bảo mật / audit | Secret scan + dependency audit + test trên CI mỗi push; key không để trong URL/file share; `staff` chỉ cho tool tin như chính mình | Không log nội dung/secret, audit chỉ metadata, break-glass cần Owner duyệt từng lần + audit | Cùng nguyên tắc, khác phạm vi: Relay audit ở tầng server, Muse4AI audit ở tầng app local |
| Giấy phép / trưởng thành | MIT, beta công khai 2.1.0-beta.2, tạo 2026-11-03, 2.512 star / 105 fork lúc đọc qua GitHub web ngày 2026-12-10; không affiliated Meta; không commercial use; installer Windows chưa code-sign | Private repo `kansoplant/kanso-relay`, MVP đã nghiệm thu có điều kiện, trial đang chạy; không phụ thuộc tài khoản Muse | Muse4AI mới, thay đổi nhanh, dựa vào session Muse nên dễ vỡ khi Muse đổi site — không nên dựa làm hạ tầng chính khi chưa đọc kỹ code |

## 4. Upgrade candidate — có thứ tự ưu tiên

Quy ước effort: XS = tài liệu vài giờ; S = tài liệu + test nhỏ, 1–2 ngày; M = 1 feature nhỏ + ADR + e2e, 3–7 ngày; L = thay đổi lớn, cần Owner duyệt riêng. Mọi candidate loại (a) ở dưới trước hết là **tài liệu/chuẩn**, chưa phải code Relay.

### (a) Nên học / hái được ngay (tài liệu + chuẩn trước, code sau và cần duyệt)

**A1 — Chuẩn hóa format Identity Bundle theo mẫu file của Muse4AI. Ưu tiên 1.**
- Hái gì: cấu trúc file `IDENTITY.md` / `SOUL.md` / `MEMORY.md` / `memory/` / `skills/` + API liệt kê file kèm SHA-256 từng file (`employee_files`), snapshot (30 bản), restore, export ZIP có link ký 10 phút, import ZIP ≤80 MB (`employees.md`).
- Vì sao khớp: Standard v0.1 mục 9a đã định Bundle 9 thành phần, gồm `IDENTITY.md`, `SOUL.md`, `MEMORY.md`, `memory/`, `profile.md`, `knowledge-pack/`, `access.md`, `tasks-state.md`, `manifest.yaml` kèm SHA-256 từng file. Muse4AI cho thấy 5 thành phần đầu đã có mẫu chạy thật; 4 thành phần sau (`profile.md`, `knowledge-pack/`, `access.md`, `tasks-state.md`) là phần KANSO phải giữ riêng, Muse4AI không có tương đương đầy đủ.
- Lợi ích: biến Bundle từ mô tả trừu tượng thành format file + thao tác export/import/restore cụ thể, kiểm chứng được.
- Rủi ro: thấp nếu chỉ làm tài liệu. Nếu làm code export/import trong Relay thì vi phạm ranh giới — Bundle phải ở Operational State do Hanah quản lý, **không** đưa vào Relay, **không** gửi qua tin nhắn Relay (tin tối đa 256 KiB, không có file đính kèm ở MVP).
- Effort: XS–S (soạn mapping table Bundle ↔ Muse4AI + bổ sung vào Standard, chờ anh duyệt Standard). Code (nếu có, ở ngoài Relay): M.
- Ảnh hưởng A1–A14: không, nếu chỉ tài liệu. Gián tiếp giúp A10 (khôi phục sau restart/thay VM) khi drill thật chạy.
- Ảnh hưởng Standard mục 9: trực tiếp, tích cực — làm rõ 9a (format + checksum) và 9b (phân biệt Knowledge / Operational State: Bundle ở Operational State, không lên GitHub).

**A2 — Quy trình đổi tài khoản / đổi harness 7 bước có đọc lại so sánh + undo/retry. Ưu tiên 2.**
- Hái gì: 7 bước của Muse4AI (back up → read target → plan → write → read back and compare → attach → record), fail ở bước nào thì dừng ở bước đó, giữ nguyên chỗ cũ, retry/undo được; 2 chế độ `merge` / `clean`; lịch sử swap (`employee_swaps`); CLI báo `Stopped at step {step}` + đếm `written / already same / kept / deleted` (`README.md`; `employees.md`; `desktop/cli/muse4ai.mjs` chuỗi `swap_stopped`, `swap_counts`).
- Vì sao khớp: Standard 9c đã có 9 bước khôi phục (đóng băng → xuất bundle → verify checksum → nhập → đối chiếu task dở với hiện thực → xử lý task quá hạn → không lặp hành động không đảo ngược → kiểm tra trước khi giao lại → ghi lại). Muse4AI bổ sung chi tiết thực hành mà Standard còn thiếu: đọc lại so sánh từng file sau khi ghi, phân biệt merge/clean, và undo có ghi lại.
- Lợi ích: giảm rủi ro mất/dính profile khi đổi tài khoản/harness; có số đo tự báo 96–190 giây cho 2 lần đổi thật (chưa kiểm chứng độc lập).
- Rủi ro: trung bình. Muse4AI đổi **tài khoản Muse**, không phải đổi harness nói chung; conversation cũ không đi theo, setting tài khoản không đi theo — đúng với Standard 9e (đổi môi trường không đổi slug/vai trò), nhưng khi áp cho Peter/Ethan/Tony (không phải tài khoản Muse nào cũng giống nhau) phải ghi rõ cái gì đi theo, cái gì ở lại, như bảng của Muse4AI.
- Effort: S (viết checklist khôi phục/đổi harness theo mẫu này vào Standard + SOP, kèm test khôi phục thử). Code: không cần trong Relay.
- Ảnh hưởng A1–A14: không trực tiếp. Giúp M3/M5 recovery (A10) khi drill thật.
- Ảnh hưởng Standard mục 9: trực tiếp — làm cụ thể 9c bước 3–4 và 9d (tiêu chí 4 điểm khớp).

**A3 — Ngữ nghĩa idempotency / replay + hướng dẫn client “đừng giao lại việc mới”. Ưu tiên 3.**
- Hái gì: cùng `request_id` gửi lại thì trả đúng task cũ + `replayed: true` (REST `200` + `Idempotent-Replayed: true`); dùng cùng id cho việc khác thì `409 idempotency_conflict`; `task_wait` timeout không phải lỗi, chờ lại cùng mã; **không** gọi `task_rerun` tự ý khi task fail sau khi đã gửi tới Muse, phải hỏi người dùng trước (`employees.md`; `SKILL.md`).
- Relay đã có: `idempotency_key` bắt buộc, DB-unique, gửi trùng trả `duplicate`; ack idempotent, lần 2 vào `missing` (A5, A6, A8). Cái thiếu là phần hướng dẫn client và taxonomy lỗi ở phía hook/worker.
- Lợi ích: giảm tin trùng và hiệu ứng trùng khi hook/worker retry; rõ ràng cho agent bên ngoài viết adapter (Javis/Hermes/Muse4AI làm harness).
- Rủi ro: thấp. Chỉ tài liệu + có thể thêm test client nhỏ, không đổi API.
- Effort: XS (bổ sung vào `docs/api/rest.md`/`mcp.md` + hướng dẫn hook: retry thì giữ nguyên key, timeout thì chờ lại, không tạo việc mới).
- Ảnh hưởng A1–A14: củng cố A5/A6/A8, không đổi tiêu chí.
- Ảnh hưởng Standard mục 9: gián tiếp — hỗ trợ 9c bước 7 (không lặp hành động không đảo ngược khi chưa rõ lần trước làm tới đâu).

**A4 — Phân quyền key theo phạm vi + “chỉ thấy việc mình giao” + log gọi API ghi tên app. Ưu tiên 4.**
- Hái gì: 3 mức `read/generate/staff` lồng nhau; key `generate` chỉ thấy task do mình giao, task của key khác trả `404` như không tồn tại; bản 2.1.0-beta.2 ghi log API hiện tên connected app thay vì “—” (`employees.md`; `CHANGELOG.md` 2.1.0-beta.2).
- Relay đã có: scope `messaging`/`admin`, mailbox isolation (đọc mailbox người khác → 403, thread không phải thành viên → 404), audit chỉ metadata. Cái học được là cách diễn đạt “sees only own” + log ghi tên caller để truy vết.
- Lợi ích: dashboard/audit rõ ai làm gì hơn, không lộ nội dung.
- Rủi ro: thấp–trung bình. Nếu thêm trường tên caller vào audit thì phải giữ nguyên tắc metadata-only, không ghi nội dung/secret (A14).
- Effort: S (tài liệu) / M (nếu thêm tên caller vào audit log + dashboard).
- Ảnh hưởng A1–A14: trung tính–tích cực cho A9/A14 nếu làm đúng; cần chạy lại e2e A9/A14 nếu đổi code.
- Ảnh hưởng Standard mục 9: nhỏ — hỗ trợ 9a `access.md` (ghi quyền theo phạm vi, có thời hạn, ai cấp).

**A5 — Snapshot / checkpoint có SHA-256 + export/import ZIP. Ưu tiên 5.**
- Hái gì: snapshot 30 bản, restore bất kỳ, export ZIP (link ký 10 phút), import ZIP ≤80 MB, liệt kê file kèm SHA-256 (`employees.md`).
- Vì sao khớp: Standard 9b yêu cầu checkpoint Operational State trước mỗi lần đổi môi trường / trước hành động khó đảo ngược, ghi ngày giờ + task dở + checksum file trạng thái chính.
- Lợi ích: có mẫu thao tác khôi phục cụ thể thay vì chỉ nói “tạo checkpoint”.
- Rủi ro: trung bình. Export ZIP chứa toàn bộ profile — phải cấm secret trong đó (Standard mục 10), link ký ngắn hạn, chỉ Hanah xuất.
- Effort: M (làm ngoài Relay, ở Operational State; không làm trong Relay).
- Ảnh hưởng A1–A14: gián tiếp giúp A10/A11.
- Ảnh hưởng Standard mục 9: trực tiếp — làm cụ thể 9a (manifest + checksum) và 9b (checkpoint).

**A6 — Kỷ luật CLI/key: exit code, key không in ra, file key chmod 600, cảnh báo HTTP không mã hóa. Ưu tiên 6.**
- Hái gì: CLI 1 file, exit code 0–4 (0 xong, 1 sai dùng/từ chối, 2 không tới được server, 3 task/đổi tài khoản fail, 4 hết timeout mà task vẫn chạy); key không in ra, file key chỉ chủ đọc được (không thì không dùng key đó), cảnh báo plain HTTP (“ai ở giữa đường cũng đọc được khoá”) (`desktop/cli/muse4ai.mjs`).
- Lợi ích: áp cho hook/diagnostic CLI của Relay (nếu sau này có) thì ít rò key hơn.
- Rủi ro: thấp nếu chỉ làm chuẩn viết CLI/hook.
- Effort: S (ghi vào Engineering Standard / SOP).
- Ảnh hưởng A1–A14: không trực tiếp.
- Ảnh hưởng Standard mục 9/10: hỗ trợ 9c (không dùng credential cũ trong file) và mục 10 (không lưu secret).

### (b) Có thể xem xét sau MVP (cần ADR + Owner duyệt, không làm ngay)

**B1 — Long-poll `task_wait` (timeout 1–120s, `timed_out` không phải lỗi).**
- Muse4AI: `task_wait` chờ tới 120s, hết thì `timed_out: true`, gọi lại cùng mã. Relay hiện: hook poll 10s, không WebSocket (ADR-0008), không long-poll.
- Lợi ích: giảm số lần poll rỗng, có thể giảm latency cảm nhận.
- Rủi ro: đổi mô hình chi phí/quota và A1 (0 wake khi idle) / A2 (median/p95) — long-poll giữ kết nối, cần đo lại. Không làm khi chưa có nhu cầu chứng minh.
- Effort: M. Cần ADR mới + e2e lại A1–A4.

**B2 — Trạng thái chờ rõ ràng: `waiting_account`, `employee_busy` + `Retry-After`.**
- Muse4AI có trạng thái chờ tài khoản / đang đổi tài khoản, task tự chạy khi tài khoản sẵn sàng.
- Lợi ích: dashboard/ops rõ hơn vì sao tin chưa chạy (tài khoản hết usage, đang đổi, v.v.).
- Rủi ro: đổi máy trạng thái queue/message của Relay (hiện `queued/claimed/acked/dead/purged/expired`) — cần ADR, ảnh hưởng A9/A12 nếu làm sai.
- Effort: M.

**B3 — OAuth 2.1 + dynamic client registration + approve mã 6 số, token 1 giờ + refresh xoay vòng.**
- Muse4AI làm OAuth server riêng cho ChatGPT/Claude app/Codex/Cursor/VS Code.
- Lợi ích: agent ngoài kết nối không cần giữ key dài hạn `msk_`/`kr_`.
- Rủi ro: cao — thêm mặt tấn công lớn, quản lý refresh/revoke, secret; Relay hiện dùng Bearer `kr_` + SHA-256 hash đã đủ cho team nội bộ. Chỉ xem xét khi có agent ngoài thật sự cần.
- Effort: L. Cần Owner duyệt + security review riêng.

**B4 — Giới hạn số task chưa xong / số wait cùng lúc (400 task, 40 wait → 429).**
- Muse4AI giới hạn để tránh 1 key làm ngập queue.
- Relay đã có rate limit 60/120 req/phút, nhưng chưa có cap số tin pending theo agent.
- Lợi ích: chống ngập queue.
- Rủi ro: trung bình — cap sai sẽ làm agent thật bị chặn, ảnh hưởng A6/A13.
- Effort: M, cần đo tải trước.

**B5 — Remote access qua tunnel/domain ổn định (không dùng tunnel tạm đổi mỗi lần mở app).**
- Muse4AI: Quick tunnel đổi địa chỉ mỗi lần mở app; named tunnel/domain riêng thì ổn định hơn.
- Relay trial đã dùng domain `relay.cucmamxoi.com` qua Cloudflare Tunnel — bài học này Relay đã làm đúng, chỉ cần ghi thành quy tắc: team dùng domain ổn định, không dùng tunnel tạm.
- Effort: XS (tài liệu).

### (c) KHÔNG nên copy

**C1 — Sinh ảnh/video Muse (`muse_generate`, `muse_chat`, `muse_extend_video`, Studio/Queue/Batches/Library).**
- Vì sao không: ngoài scope MVP (spec §1.2 không có media; tin text tối đa 256 KiB), dựa vào session Muse đã đăng nhập nên dễ vỡ khi Muse đổi site, Muse4AI tự ghi “not affiliated with Meta”, “Not for commercial use”, “following Muse's terms is your responsibility”. Đưa vào Relay sẽ kéo cả rủi ro ToS + chi phí usage vào hạ tầng team.
- Nếu team cần ảnh/video: làm ở tầng harness/agent (ví dụ Peter dùng Muse4AI làm harness), không làm trong Relay.

**C2 — Team chat nội bộ thay Relay.**
- Muse4AI tự ghi nhân viên không tự giao việc cho nhau, không có org chart, manager là agent ngoài hoặc người dùng. Copy mô hình này vào Relay sẽ tạo 2 hệ team song song, đụng ranh giới spec §7 + GOAL (Relay không làm phân công/quản trị).

**C3 — Đưa task management vào trong Relay (`task_create`/`task_wait`/`task_reply`/`task_rerun`, mã `V-0012`, làm song song 10–20 task).**
- Vì sao không: vi phạm ranh giới đã chốt (spec §7, GOAL) và MVP FROZEN. Task lifecycle ở `TASKS.md` của Hanah.
- Phân biệt rõ: **mã task dạng `V-0001` thì có thể mượn làm quy ước đặt tên trong `TASKS.md` ở tầng tài liệu**, không phải đưa bảng task vào Relay. Nếu anh muốn, em ghi quy ước này vào SOP sau, không đổi code Relay.

**C4 — Mô hình desktop-only (app phải mở, máy phải bật; Windows chính, Linux experimental, chưa có macOS).**
- Relay cần server chạy 24/7, nhiều máy, phục hồi sau restart/thay VM (A10). Copy mô hình này sẽ phá A1/A2/A10.

**C5 — Lái session Muse đã đăng nhập qua UI/proxy từng tài khoản.**
- Fragile, khó audit, rủi ro secret/session. Relay dùng token `kr_` rõ ràng + MCP, không scrape session.

## 5. Ảnh hưởng tới 14 tiêu chí nghiệm thu — tóm tắt

| Nhóm | Ảnh hưởng |
|---|---|
| (a) A1–A6, chỉ tài liệu/chuẩn | Không đổi A1–A14. Không cần chạy lại e2e, trừ khi sau này làm code theo chuẩn đó thì chạy lại phần liên quan. |
| (a) A4–A5, nếu thêm tên caller / export ZIP | Cần chạy lại A9 (403/404, không lộ nội dung) và A14 (dashboard không lộ nội dung) trước khi nhận. |
| (b) B1–B4, nếu làm | Phải có ADR + chạy lại A1–A4 (wake/latency), A6/A13 (không mất/không trùng), A9 (auth) tùy candidate. Không tự nhận PASS bằng lời. |
| (c) C1–C5, nếu làm | Phá ranh giới MVP + cần nghiệm thu lại toàn bộ; không làm. |

## 6. Ảnh hưởng tới Agent Standard v0.1 mục 9

| Standard 9 | Muse4AI có gì | Còn thiếu / lệch |
|---|---|---|
| 9a Identity Bundle 9 file + `manifest.yaml` SHA-256 | Có 5/9 dạng file chạy thật: `IDENTITY.md`, `SOUL.md`, `MEMORY.md`, `memory/`, `skills/`; có SHA-256 từng file, snapshot, export ZIP | Thiếu `profile.md`, `knowledge-pack/`, `access.md`, `tasks-state.md`, `manifest.yaml` dạng chuẩn; không có version bundle `v<major>.<minor>` |
| 9b Knowledge vs Operational State | Phân biệt rõ: profile/task/backup ở local, không đưa lên server của họ; “Nothing is relayed through a server we run” | Muse4AI không có khái niệm kho chung Single Writer; Bundle của nó ở local 1 máy, chưa có checkpoint Operational State theo lịch |
| 9c Quy trình khôi phục 9 bước | Có 7 bước đổi tài khoản + đọc lại so sánh + undo/retry, khá gần bước 2–4 của 9c | Thiếu đóng băng task, đối chiếu task dở với hiện thực, xử lý task quá hạn thành `interrupted`, kiểm tra 4 điểm trước khi giao lại, ghi lại đầy đủ |
| 9d Kiểm thử khôi phục định kỳ, 4 điểm khớp | Không thấy quy định test khôi phục định kỳ; chỉ có số đo 2 lần đổi thật (96–190s) | Cần giữ yêu cầu 9d của mình, không hạ xuống mức “đổi được 2 lần là đủ” |
| 9e Danh tính không phụ thuộc môi trường | Đúng tinh thần: đổi tài khoản giữ nhân viên, handle/task history đi theo | Conversation cũ và setting tài khoản không đi theo — phải ghi rõ vào Standard, giống bảng của Muse4AI, để khỏi hiểu lầm là “mọi thứ đi theo” |

## 7. Chưa đủ căn cứ — ghi rõ để khỏi suy diễn

1. Em **không chạy app Muse4AI, không đăng nhập, không tạo nhân viên/task thật**. Mọi số đo (20 task/31 giây, đổi tài khoản 96–190 giây, 1.243 test) là số tác giả tự báo trong README/CHANGELOG, chưa kiểm chứng độc lập.
2. Em **không đọc hết code swap/task** — chỉ đọc docs + `agent-kit/` + phần đầu `desktop/src/main/employee/tasks.ts` (ghi rõ task là queue entry của 1 nhân viên, mỗi turn chạy như job “Hỏi đáp”, không tự gửi lại turn) và `desktop/cli/muse4ai.mjs` (exit code, key handling, chuỗi swap). Chưa audit `vault.ts`, `api/mcp.ts`, `api/staff.ts`, `employee/service.ts` đầy đủ, chưa kiểm tra secret có lọt vào log/repo không.
3. Số star/fork (2.512 star / 105 fork lúc đọc qua GitHub web ngày 2026-12-10) là con số tại thời điểm đọc, thay đổi nhanh; không dùng làm bằng chứng chất lượng.
4. Lệch version: README ghi 2.1.0-beta.2, CLI ghi 2.1.0-beta.3 — có thể bản clone mới hơn README, hoặc CLI đi trước. Chưa đối chiếu commit hash (không chạy git trong thư mục clone theo quy tắc an toàn sau khi clone).
5. Lệch giới hạn tin Relay: spec §3.1 ghi 64 KB, `mcp.md` ghi 256 KiB. Em ghi lại đây để đối chiếu, không tự chọn 1 con số.
6. Em chưa kiểm chứng Muse4AI trên Linux/macOS, chưa kiểm chứng OAuth, tunnel, proxy từng tài khoản, và chưa kiểm chứng khả năng chịu tải khi nhiều nhân viên cùng chạy.

## 8. Khuyến nghị — thứ tự làm, nếu anh đồng ý

1. **P0 — làm ngay ở tầng tài liệu, không đổi code Relay:** A1 (mapping Bundle ↔ Muse4AI) + A2 (checklist đổi tài khoản/harness 7 bước + merge/clean + undo) + A3 (ngữ nghĩa idempotency/replay cho hook/worker). Đưa vào Agent Standard v0.1 và SOP, trình anh duyệt cùng Standard.
2. **P1 — sau khi Standard được duyệt, xem xét:** A4 (tên caller trong audit) + A5 (snapshot/export ZIP ở Operational State) + A6 (kỷ luật CLI/key). Làm ngoài Relay trước, không đụng MVP.
3. **P2 — chỉ khi có nhu cầu thật + ADR + Owner duyệt:** B1–B4. Không làm B3 (OAuth) khi chưa có agent ngoài thật sự cần.
4. **P3 — không làm:** C1–C5.
5. **Bước kiểm chứng tiếp theo (nếu anh muốn):** đọc sâu `desktop/src/main/employee/service.ts`, `employee/store.ts`, `api/mcpStaff.ts`, `vault.ts` để xác nhận swap/snapshot có đúng như docs không, trước khi đưa A1/A2 thành chuẩn chính thức. Không đăng nhập, không chạy app trong bước này.

---
*Nguồn chính: `/tmp/muse4ai/README.md`, `/tmp/muse4ai/CHANGELOG.md`, `/tmp/muse4ai/SECURITY.md`, `/tmp/muse4ai/agent-kit/muse4ai/SKILL.md`, `/tmp/muse4ai/agent-kit/muse4ai/references/{tools,employees,workflows,setup,troubleshooting}.md`, `/tmp/muse4ai/desktop/cli/muse4ai.mjs`, `/tmp/muse4ai/desktop/src/main/employee/tasks.ts` (phần đầu); `~/workspace/projects/kanso-relay/docs/specification.md`, `~/workspace/projects/kanso-relay/ARCHITECTURE.md`, `~/workspace/projects/kanso-relay/docs/api/rest.md`, `~/workspace/projects/kanso-relay/docs/api/mcp.md`, `~/workspace/goals/kanso-relay-h-t-ng-giao-ti-p-ai-agent-c-l-p/GOAL.md`, `~/workspace/projects/kanso-agent-standard/01-agent-standard.md` mục 9. Báo cáo này không thay đổi bất kỳ file nào khác.*
