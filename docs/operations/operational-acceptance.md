# Operational Acceptance Checklist — KANSO Relay

Status: **CHUẨN BỊ NGHIỆM THU — chưa nghiệm thu.** Tài liệu này là
checklist nghiệm thu vận hành (operational acceptance) trước khi
triển khai production. **Không phải là phê duyệt triển khai.**
Production vẫn cần quyết định riêng của Owner (D-9,
`docs/deployment/production.md` §1).

- Repo: `kansoplant/kanso-relay` (Private), main `fbe5b44`
  (merge `m5/mvp-acceptance-decision`).
- Ngày soạn: 2026-12-08. Branch: `ops/acceptance-checklist`.
- Phạm vi: chỉ tài liệu (docs). Không thay đổi code, không triển
  khai production, không push GitHub.

## Cách đọc

- **Tiêu chí pass/fail** ghi rõ cho từng mục. Một mục chỉ được
  đánh **ĐẠT** khi có bằng chứng đã ghi trong cột Bằng chứng.
- **CHƯA ĐẠT** = đã kiểm tra và thấy thiếu / chưa thỏa tiêu chí.
- **CHƯA KIỂM CHỨNG** = chưa thể kiểm tra được (thường vì chưa có
  production host) — không được đọc là đạt.
- **MỘT PHẦN** = một phần có bằng chứng, phần còn lại chưa có.
- Bằng chứng trỏ tới file/kết quả hiện có trong repo. Chỗ nào ghi
  "chưa có bằng chứng" là chưa có — không tự tuyên bố đạt.
- MVP Functional Acceptance (Owner 2026-12-08 13:09, có điều kiện)
  là nghiệm thu **chức năng**, không phải nghiệm thu vận hành.
  Checklist này không thay thế quyết định đó và không tự cho là
  production đã sẵn sàng.

## Tổng kết nhanh (đếm ở cuối tài liệu)

- Tổng số mục: **58**.
- **ĐẠT (có bằng chứng): 32.**
- **MỘT PHẦN: 5.**
- **CHƯA ĐẠT: 15.**
- **CHƯA KIỂM CHỨNG: 6.**
- Kết luận: **chưa đủ điều kiện nghiệm thu vận hành.** Các mục
  chặn (blocker) nằm ở §10.

---

## 1. Vận hành hàng ngày

| # | Mục kiểm tra | Tiêu chí pass | Bằng chứng | Trạng thái |
|---|---|---|---|---|
| A1 | Health check: public `/health` trả `status: ok`, `database: ok` (tối thiểu); `queueDepth`, `deadLetterCount` chỉ có ở `GET /admin/health` (admin token) | Endpoint tồn tại, định dạng đúng, đã chạy thật trên API + PostgreSQL thật | `docs/deployment/operations.md` §2.1; chạy thật trên dev (M4 live verification, production.md §4.1: `/health` → `ok`); e2e M5 100/100 trên PostgreSQL 16.16; sau remediation 2026-12-08 (Codex 4.7c): public `/health` không còn trả queue metrics — `security-hardening` e2e 7/7 + `rest-mcp` 16/16 trên main đã merge. | **ĐẠT** |
| A2 | Quy trình daily routine 5 phút (health, dashboard, dead-letter, log 24 h, backup) | Quy trình viết thành văn bản, từng bước có lệnh cụ thể | `docs/deployment/operations.md` §1 | **ĐẠT** |
| A3 | Giám sát / cảnh báo: operator biết relay sập bằng cách nào | Có cơ chế poll `/health` từ bên ngoài + kênh cảnh báo tới người trực, đã kiểm chứng hoạt động | **Chưa có bằng chứng.** Chỉ có endpoint `/health`; production.md §2 hàng 17 (monitoring) còn trống, chưa có setup nào. Không có Prometheus/Uptime/alerting trong repo. | **CHƯA ĐẠT** |
| A4 | Log API / PostgreSQL / reverse proxy truy cập được; log rotation | Đường dẫn log ghi rõ; có chính sách rotation để disk không đầy vì log | Đường dẫn log: operations.md §2.3 (`journalctl -u kanso-relay-api`, `/var/log/postgresql/`, nginx logs). **Chưa có bằng chứng** về cấu hình log rotation / retention cho log. | **MỘT PHẦN** |
| A5 | Dashboard vận hành được: queues, dead-letter, metrics, audit, không lộ nội dung | Chạy trên trình duyệt thật ở 5 kích thước màn hình, dữ liệu mô phỏng quy mô thực tế, 0 lỗi console, không lộ nội dung | A14: code + test 65/65 web unit; real-browser check **25/25 PASS** (`docs/benchmark/milestone-5-responsive.md`, Playwright + Chrome for Testing 159, 2026-12-08) | **ĐẠT** |
| A6 | Xử lý dead-letter có quy trình (liệt kê, tìm nguyên nhân, quyết định retry/abandon, ghi incident) | Quy trình viết thành văn bản, đúng giới hạn kỹ thuật (không có endpoint redeliver; retry = sender gửi lại) | `docs/deployment/operations.md` §4 | **ĐẠT** |
| A7 | Retention job chạy (purge theo TTL 7 ngày / 24 h / 14 ngày / 30 ngày) | Job chạy định kỳ trong production và có log lần chạy đầu tiên sau 24 h | Code + e2e: A11 PASS (`messaging-queue-retention.e2e-spec.ts`, M5 30/30; sau remediation 2026-12-08: lọc SQL-side + trigger tay `POST /admin/retention/run`, retention e2e 16/16 trên main đã merge). **Chưa có bằng chứng** chạy trên production (chưa có production host; production.md §7 yêu cầu verify sau 24 h đầu). Lưu ý: lịch chạy vẫn là timer trong process (reset khi restart); trigger tay là đường catch-up. | **CHƯA KIỂM CHỨNG** |
| A8 | Ops log: mọi incident, drill, thay đổi được ghi lại ở một nơi cố định | Có vị trí + định dạng ops log đã định sẵn, đã dùng ít nhất một lần | **Chưa có bằng chứng.** operations.md nhắc "ops log" ở nhiều chỗ (§4, §7.1, §11) nhưng không định nghĩa vị trí/định dạng/file nào trong repo. | **CHƯA ĐẠT** |

## 2. Sao lưu và phục hồi

| # | Mục kiểm tra | Tiêu chí pass | Bằng chứng | Trạng thái |
|---|---|---|---|---|
| B1 | Phương pháp backup: `pg_dump` toàn bộ PostgreSQL (ciphertext + metadata + token hash; master key KHÔNG nằm trong backup) | Quy trình viết thành văn bản, đúng nguyên tắc ADR-0005 | `docs/recovery/backup-restore.md` §1–§2; `docs/deployment/operations.md` §7.1 | **ĐẠT** |
| B2 | Lịch backup production (hàng ngày) | Có lịch chạy cố định (cron/systemd timer), đã chạy ít nhất một lần trên production host | **Chưa có bằng chứng.** backup-restore.md: "Schedule and storage location for production are still open (production guide D-8)". Không có cron/timer nào trong repo. | **CHƯA ĐẠT** |
| B3 | Nơi lưu backup: ngoài host relay, mã hóa at-rest, chỉ operator đọc được | Vị trí lưu + quyền truy cập đã xác định và ghi lại | **Chưa có bằng chứng.** D-8 còn mở (production.md §1). operations.md §7.1 chỉ nêu yêu cầu, chưa có vị trí cụ thể. | **CHƯA ĐẠT** |
| B4 | Rotation backup tối đa 7 ngày (ADR-0005) được thực thi, không chỉ là chính sách | Script rotation tồn tại, test pass, và đã chạy (dry-run trước, rồi chạy thật) trên thư mục backup thật | Script `scripts/backup-rotate.sh` tồn tại; test `scripts/backup-rotate.test.sh` **21/21 PASS** (chạy lại 2026-12-08 trong task này). **Chưa có bằng chứng** chạy trên production (chưa có lịch, chưa có thư mục backup thật). | **MỘT PHẦN** |
| B5 | Restore đã kiểm chứng: dump khôi phục được, row counts + checksum khớp | Có drill restore ghi lại (file, counts trước/sau, kết quả) trên scratch DB | **Scratch DB: ĐẠT.** M5 Worker C, scenario S4 (`docs/recovery/recovery-verification.md` §1.4): dump 41 604 bytes, restore exit 0, counts giống hệt (messages 18, queue 18, processed 14, audit 19), checksum md5 khớp từng bảng, dump không chứa token plaintext. **Production: chưa có bằng chứng** — chưa có backup production nào để drill; operations.md §7.1 yêu cầu drill hàng tháng. | **MỘT PHẦN** |
| B6 | Runbook restore khi incident (dừng API → restore → verify migrations + queue depth → restart → probe) | Runbook viết thành văn bản, từng bước có lệnh và điểm kiểm tra | `docs/deployment/operations.md` §7.2; `docs/recovery/backup-restore.md` (mục Production procedure) | **ĐẠT** |
| B7 | VM replacement drill trên host thật (M-3) | Drill chạy trên host mới hoàn toàn, chỉ từ repo + `pg_dump` + master key: counts khớp, queue depth khớp, redelivery đúng IDs (0 mất, 0 thừa), 1 tin mới chảy end-to-end | **Chưa có bằng chứng.** Plan tồn tại (`docs/recovery/vm-replacement-drill-plan.md`) nhưng **chưa chạy**, cần Owner phê duyệt plan trước. M-3 hiện chỉ PASS ở mức mô phỏng (`docs/benchmark/milestone-5-acceptance.md` §0/§4). | **CHƯA ĐẠT** |
| B8 | Master key sẵn sàng tại lúc restore (custody + lịch sử key-version `key_id`) | Người giữ key, cách lấy key khi restore, và lịch sử key-version đã xác định | **Chưa có bằng chứng.** D-2 còn mở từ M1 (production.md §1; specification §9.1). Không có key-version history nào được ghi lại. | **CHƯA ĐẠT** |

> Ghi chú đếm: B4 và B5 mỗi mục tính là **MỘT PHẦN** (2 mục MỘT PHẦN
> trong §2).

## 3. Kiểm soát truy cập và secret

| # | Mục kiểm tra | Tiêu chí pass | Bằng chứng | Trạng thái |
|---|---|---|---|---|
| C1 | Master key: ai tạo, ai giữ, ai backup, quy trình rotation/revocation | Quyết định Owner bằng văn bản + quy trình rotation có thể thực thi | **Chưa có bằng chứng.** D-2 còn mở từ M1 (production.md §1; specification §9.1). Không có cơ chế rotation key đang hoạt động — production.md §6 ghi rõ rotation key không phải live rotation, cần migration plan. | **CHƯA ĐẠT** |
| C2 | Admin token đầu tiên: ai giữ, bàn giao thế nào | Quyết định Owner + thủ tục tạo token đầu tiên đã định sẵn (hiện là insert DB thủ công, chưa có bootstrap CLI) | Thủ tục manual SQL có trong production.md §5.4. **Chưa có bằng chứng** quyết định người giữ (D-3 còn mở). | **CHƯA ĐẠT** |
| C3 | Token issue / rotate / revoke qua API + audit đầy đủ | Endpoint tồn tại, plaintext chỉ hiện 1 lần, mọi thao tác audit (`token.issue/rotate/revoke`), e2e pass | `docs/deployment/operations.md` §5; `docs/api/rest.md` §5.3–§5.4; e2e M5 (A9: revoked token → 403) | **ĐẠT** |
| C4 | Lịch rotate token định kỳ do Owner đặt | Có lịch rotate (chu kỳ + người thực hiện) đã được Owner quyết | **Chưa có bằng chứng.** operations.md §5.2: "the rotation process itself is an open Owner decision". Hiện chỉ rotate khi nghi lộ hoặc khi quyền truy cập thay đổi. | **CHƯA ĐẠT** |
| C5 | Admin xem metadata toàn bộ thread không cần membership (ADR-0013) | Endpoint `GET /admin/threads*` tồn tại, chỉ trả metadata, e2e pass | `docs/api/rest.md` §5.5 (`GET /admin/threads`, `/:id`, `/:id/messages`); `apps/api/src/admin/admin.controller.ts`; ADR-0013; e2e `m5-security.e2e-spec.ts` | **ĐẠT** |
| C6 | Break-glass inspect/purge: giữ lại, mỗi lần dùng cần Owner phê duyệt + audit đầy đủ | Quyết định Owner bằng văn bản; endpoint audit `message.inspect` / `message.purge` (metadata-only); e2e pass | Owner quyết 2026-12-08 giữ inspect (specification §9.4; operations.md §4.1; production.md D-4 đã quyết); e2e `m5-security.e2e-spec.ts` | **ĐẠT** |
| C7 | Không secret trong repo; CI quét secret mỗi lần commit | CI có job quét secret; lần quét gần nhất sạch; không có `.env`/key/token trong repo | `AGENTS.md` (Secrets); `.github/workflows/ci.yml` có secret scan; acceptance record: "no secret in the diff" (M5 follow-up, main `a0da32b`); OSV audit `docs/benchmark/m5-osv-audit-2026-12-08.json`: 0 findings | **ĐẠT** |

## 4. Xử lý sự cố (runbook cho các lỗi đã biết)

| # | Mục kiểm tra | Tiêu chí pass | Bằng chứng | Trạng thái |
|---|---|---|---|---|
| D1 | API sập (không phản hồi `/health`) | Runbook: check systemd → log → restart; pending an toàn (A10 đã kiểm chứng kill/restart, 0 mất) | operations.md §9 hàng 1 + §2; A10 PASS (M3 + M5 Worker C S5: kill -9 API mid-claim, cùng batch ID sau restart) | **ĐẠT** |
| D2 | DB sập (`/health` degraded, `database: error`) | Runbook: check PostgreSQL → `DATABASE_URL` (không in password) → disk → restart DB rồi API | operations.md §9 hàng 2 + §2; M5 Worker C S6: PostgreSQL restart mid-processing, cùng batch ID, ack sạch | **ĐẠT** |
| D3 | Hook failed / agent không nhận tin | Runbook: dry-run `hook.sh --once` chẩn đoán (401/403 = token; unreachable = URL/TLS; worker kẹt = check `state/worker.info`, không kill mù) | operations.md §9 ("agent not receiving") + §7; M5 Worker C S7a: kill hook mid-poll, worker mồ côi ack đủ batch, không wake trùng | **ĐẠT** |
| D4 | Harness sập / hook không wake được worker | Có fallback đang hoạt động, hoặc quyết định Owner bằng văn bản về fallback + quy trình thủ công thay thế | **Chưa có bằng chứng.** Không có fallback đang hoạt động: `docs/deployment/hook.md` §5 — "There is no working fallback today"; cron 60 s ADR-0011 chưa từng được đăng ký và không thể wake worker; đề xuất fallback (cron turn tự làm việc của worker) cần quyết định Owner riêng. Fallback hiện tại chỉ là thủ công: khôi phục hook (§7). Đây là hạng mục mở số 3 trong quyết định MVP 2026-12-08 13:09. | **CHƯA ĐẠT** |
| D5 | Disk đầy | Runbook: `df -h`, `pg_database_size`, prune backup > 7 ngày bằng `backup-rotate.sh` (dry-run trước), check `journalctl --disk-usage`; cấm xóa volume DB live | operations.md §9 hàng cuối; `scripts/backup-rotate.sh` + test 21/21. Cảnh báo disk chủ động (monitoring) thì chưa có — xem A3. | **ĐẠT** (runbook) |
| D6 | Batch kẹt / lease hết hạn / dead-letter sau 5 lần thử | Lease 300 s hết hạn → requeue tự động; retry backoff +10 s; quá 5 lần → dead-letter + audit; đã kiểm chứng bằng wall-clock thật | operations.md §3.2–§3.3, §4; M5 Worker C S5: chờ thật 305 s, re-deliver đúng 2 IDs, `attempt_count` 2, đúng 1 effect mỗi tin | **ĐẠT** |
| D7 | Relay down → outbox spool → relay lên lại, đủ 3/3 đúng 1 lần | Outbox `.processing` phục hồi sau kill mid-drain; dedup bằng `idempotencyKey` | A13 PASS; M5 Worker C S7b: kill drain giữa chừng, 2 dòng còn trong `.processing`, drain phục hồi gửi +3 đúng 1 lần, outbox rỗng | **ĐẠT** |
| D8 | Escalation: khi nào báo Owner, trong bao lâu, ai là người trực | Quy tắc escalation viết thành văn bản (relay sập > 30 phút không xử lý được → báo Owner; rò rỉ nội dung / nghi mất key / nghi mất dữ liệu → báo ngay); tên + kênh liên hệ người trực đã ghi | Quy tắc: operations.md §11 (đầy đủ). **Chưa có bằng chứng** tên người trực + kênh liên hệ đã ghi xuống (production.md §7 có checkbox "on-call contact and escalation path written down" chưa tick). | **MỘT PHẦN** |

## 5. Năng lực và giới hạn

| # | Mục kiểm tra | Tiêu chí pass | Bằng chứng | Trạng thái |
|---|---|---|---|---|
| E1 | Rate limit: agent 60 req/min, admin 120 req/min (ADR-0015), REST + MCP chung | Giới hạn ghi trong contract; e2e chứng minh agent burst 70 → 429 một phần, admin burst 70 → toàn 200, admin burst 130 → 429 một phần | `docs/api/rest.md` §2; ADR-0015; `apps/api/test/m5-security.e2e-spec.ts` | **ĐẠT** |
| E2 | Lease 300 s, renew tối đa 10 lần (~55 phút giữ tối đa), retry backoff | Hành vi đúng spec, e2e pass | ADR-0012; rest.md §5.7; `apps/hook/renew.sh` (renew mỗi 150 s); e2e M5 | **ĐẠT** |
| E3 | Latency send → worker-start: median ≤ 30 s, p95 ≤ 60 s (với real wake) | Đo với real wake, N ≥ 20, median/p95 trong ngưỡng | M-2 PASS: N=20, median **10 501,5 ms**, p95 **12 789 ms** (`docs/benchmark/reuse-measurements.md` §2, §10; raw `reuse-results/reuse-latency.jsonl`, Hanah tính lại) | **ĐẠT** |
| E4 | Idle/burst: inbox trống 10 phút → 0 wake; burst 5/20/50 → đúng 1 wake, 0 mất/0 trùng | Đo thật, ghi raw data | A1/A3/A4 PASS M5 (Worker B: idle 58 polls 0 wakes; burst 20 → 1 wake; burst 50 → 1 wake) + WAKE-REUSE re-verify (idle 60 polls 0 wakes; batch 5 → 1 wake) | **ĐẠT** |
| E5 | Host sizing tối thiểu đã xác nhận bằng đo tải | Có kết quả load test hoặc số đo thực tế trên host production tương đương | **Chưa có bằng chứng.** production.md §4.2: ước tính 2 vCPU / 2 GB / 20 GB SSD, "ESTIMATE, needs confirmation", "No load test has been run". Số đo duy nhất là dev VM (API idle ~148 MB RSS). | **CHƯA KIỂM CHỨNG** |
| E6 | Giới hạn single-instance đã ghi nhận: rate limiter in-memory theo process, không HA, không multi-instance | Giới hạn ghi rõ trong tài liệu triển khai; không ai giả định HA tồn tại | production.md §3 ("One API instance only") và §8 (multi-instance/HA out of MVP scope) | **ĐẠT** |

## 6. Bảo mật

| # | Mục kiểm tra | Tiêu chí pass | Bằng chứng | Trạng thái |
|---|---|---|---|---|
| F1 | Không log nội dung tin, không hiện nội dung trên dashboard | Mọi response/list đều metadata-only; e2e assert không có content; real-browser check xác nhận không lộ | A9/A14 PASS; e2e `rest-mcp.e2e-spec.ts` + `messaging-queue-retention.e2e-spec.ts` (metadata-only); responsive check 25/25 PASS, 0 content visible | **ĐẠT** |
| F2 | Không rò rỉ sự tồn tại của thread/message qua lỗi auth (non-member → 404, không 403) | Hành vi đúng spec, e2e pass, Owner đã phê duyệt giữ 404 | A9 PASS (deviation đã đóng, Owner phê duyệt 2026-12-08); specification §8 A9 đã sửa text | **ĐẠT** |
| F3 | TLS bắt buộc; port 3000 không public; chỉ 443 (+ SSH) inbound | Host production đã cấu hình + kiểm chứng (DNS, cert, firewall rules) | **Chưa có bằng chứng.** D-7 còn mở (chưa có domain, chưa có cert); production.md §2 hàng 9–12 còn trống; chưa có production host. | **CHƯA KIỂM CHỨNG** |
| F4 | CORS chỉ origin production; `.env` mode 600, owner `kanso-relay`; không placeholder dev | `.env` production đã kiểm tra từng biến | **Chưa có bằng chứng.** Chưa có production host / `.env` production (production.md §5.4, §7). | **CHƯA KIỂM CHỨNG** |
| F5 | Dependency audit sạch (OSV) tại thời điểm nghiệm thu | Audit chạy trên main hiện tại, 0 CRITICAL/HIGH | `docs/benchmark/m5-osv-audit-2026-12-08.json` (2026-12-08): CRITICAL 0, HIGH 0, MEDIUM 0, LOW 0, findings [] — chạy trên main thời điểm đó. Cần chạy lại trên commit triển khai production. | **ĐẠT** (tại main `fbe5b44`; chạy lại trước go-live) |
| F6 | Token chỉ lưu hash SHA-256; backup không chứa token plaintext | Kiểm tra thực tế trên dump | M5 Worker C S4: dump đã check không chứa token plaintext (chỉ hash) | **ĐẠT** |

## 7. Quy trình thay đổi

| # | Mục kiểm tra | Tiêu chí pass | Bằng chứng | Trạng thái |
|---|---|---|---|---|
| G1 | Branch ngắn hạn theo work unit; merge vào main chỉ khi đủ điều kiện; không force push, không xóa history | Quy tắc viết thành văn bản và đang được tuân thủ | `AGENTS.md` (Branching); main `fbe5b44` sạch, merge qua branch | **ĐẠT** |
| G2 | CI xanh trước merge: lint, build, unit, e2e, secret scan | CI workflow tồn tại; lần chạy gần nhất trên main xanh | `.github/workflows/ci.yml`; acceptance §4 (main `302eff1`): lint clean, build pass, unit API 140/140, web 68/68, e2e 100/100, hook 51/51; M5 follow-up main `a0da32b`: lint clean, build pass, unit API 140/140 + web 68/68, e2e 100/100 | **ĐẠT** |
| G3 | Schema change chỉ qua migration versioned; không `synchronize: true`; migration áp dụng được + revert được trên scratch DB | 3 migrations tồn tại, đã áp dụng trong mọi lần test; quy tắc trong AGENTS.md | `apps/api/src/database/migrations/` (Init, Allowlist, RenewalCount); AGENTS.md (Code); production.md §5.6 | **ĐẠT** |
| G4 | Docs cập nhật cùng thay đổi (spec/ADR/deployment/recovery khi hành vi, API hay vận hành đổi) | Quy tắc trong AGENTS.md "Before merge" mục 5; lịch sử commit M5 cho thấy docs đi kèm code | `AGENTS.md` (Before merge, mục 5) | **ĐẠT** |
| G5 | Mọi merge vào main được review (Hanah hoặc reviewer chỉ định) dựa trên kết quả + bằng chứng, không chỉ báo cáo | Quy tắc review trong AGENTS.md; ngưỡng 2 vòng rework để re-evaluate | `AGENTS.md` (Review) | **ĐẠT** |

## 8. Tiêu chí rollback

| # | Mục kiểm tra | Tiêu chí pass | Bằng chứng | Trạng thái |
|---|---|---|---|---|
| H1 | Rollback plan theo từng tình huống (bad build, bad migration, bad DB state, bad dashboard build, key/token lộ, host loss) | Bảng rollback viết thành văn bản, mỗi tình huống có hành động cụ thể | production.md §6 (đầy đủ 6 tình huống) | **ĐẠT** |
| H2 | Snapshot trước mỗi deploy: `pg_dump` + commit + migration versions + `/health` + queue depth | Quy trình yêu cầu snapshot; đã có ít nhất một snapshot mẫu được ghi lại | Quy trình: production.md §6 ("Before every deploy…"). **Chưa có bằng chứng** snapshot nào — chưa có deploy production nào. | **CHƯA KIỂM CHỨNG** |
| H3 | Build dashboard cũ được giữ lại (`dist.prev/`) cho tới khi build mới verify xong | Quy trình trong rollback plan; đã thực hành ít nhất một lần | Quy trình: production.md §6 (bad dashboard build). **Chưa có bằng chứng** thực hành — chưa có deploy production nào. | **CHƯA KIỂM CHỨNG** |
| H4 | Key/token lộ: revoke token ngay được; rotation master key có kế hoạch | Token revoke qua API đã kiểm chứng; kế hoạch re-encryption cho master key đã có (hoặc quyết định Owner) | Token revoke: operations.md §5.3 + e2e (A9). Master key rotation: **chưa có bằng chứng** — không có cơ chế rotation, cần migration plan, là quyết định Owner (D-2, production.md §6). | **MỘT PHẦN** |

## 9. Điều kiện go / no-go triển khai production

Go-live chỉ được xem xét khi **tất cả** mục dưới đây ĐẠT. Một mục
CHƯA ĐẠT là đủ để no-go. Danh sách này không thay thế checklist
go-live ở production.md §7 — nó trỏ tới đó và bổ sung các điều
kiện vận hành từ checklist này.

| # | Điều kiện | Bằng chứng yêu cầu | Trạng thái |
|---|---|---|---|
| I1 | D-1–D-9 (production.md §1) đã được Owner phê duyệt, ghi rõ nơi/khi phê duyệt | Biên bản phê duyệt từng mục D-1..D-9 | **CHƯA ĐẠT** — D-4 (giữ inspect), D-5 (admin 120 req/min), D-6 (nguyên tắc metadata admin) đã quyết; D-1, D-2, D-3, D-7, D-8, D-9 còn mở |
| I2 | §2 Cloud-server assessment (production.md §2) điền đầy đủ, không hàng trống | Bảng assessment đã điền trên host thật | **CHƯA ĐẠT** — chưa xác định host |
| I3 | Go-live checklist (production.md §7) tick đủ, có bằng chứng từng ô | Checklist §7 hoàn thành trên host thật | **CHƯA ĐẠT** — chưa có host |
| I4 | VM Recovery Drill trên host thật PASS (M-3 đóng) | Drill log theo `docs/recovery/vm-replacement-drill-plan.md` §6 | **CHƯA ĐẠT** — xem B7; plan chưa được Owner phê duyệt để chạy |
| I5 | Quyết định fallback khi harness/hook sập (Owner) + fallback đã kiểm chứng hoặc quy trình thủ công đã chấp nhận | Quyết định Owner bằng văn bản + test fallback (nếu có) | **CHƯA ĐẠT** — xem D4; hạng mục mở số 3 trong quyết định MVP 2026-12-08 13:09 |
| I6 | MVP Functional Acceptance (có điều kiện) đã được Owner phê duyệt | Biên bản 2026-12-08 13:09 | **ĐẠT** — `docs/benchmark/milestone-5-acceptance.md` §5 (M-1/M-2 PASS, M-3 mô phỏng, không mở rộng tính năng, chưa triển khai production khi chưa phê duyệt riêng) |

## 10. Việc còn mở (blocker + việc cần làm thêm trước khi đủ điều kiện nghiệm thu vận hành)

### Blocker — phải xong trước go-live

1. **D-1/D-7: xác định production host + domain/TLS** (I2, F3, A3).
   Chưa có host, chưa có domain, chưa có cert. Không có host thì
   mọi mục "chưa kiểm chứng trên production" đều không thể đóng.
2. **D-2/C1/H4: master-key custody + rotation plan** (C1, B8, H4).
   Mở từ M1. Mất key = mất toàn bộ nội dung; lộ key = lộ toàn bộ
   nội dung; hiện không có cơ chế rotation.
3. **D-3/C2: người giữ admin token đầu tiên + bàn giao** (C2).
   Chưa có bootstrap CLI; thủ tục manual SQL đã có nhưng người giữ
   chưa được quyết.
4. **D-8/B2/B3: backup production — lịch + nơi lưu + mã hóa at-rest**
   (B2, B3). Script rotation đã có (21/21 test) nhưng chưa có lịch
   chạy và chưa có nơi lưu.
5. **B7/I4: VM Recovery Drill trên host thật** (M-3). Plan đã có,
   cần Owner phê duyệt plan rồi mới chạy; hiện chỉ PASS mô phỏng.
6. **D4/I5: fallback khi harness/hook sập.** Không có fallback
   đang hoạt động; đề xuất fallback cần quyết định Owner riêng.
7. **A3: monitoring/cảnh báo.** Chưa có cách nào để operator biết
   relay sập ngoài việc tự check tay.
8. **I1: D-9 go-live.** Owner chưa phê duyệt triển khai production.

### Việc cần làm thêm (không phải blocker go-live tuyệt đối, nhưng phải đóng trước hoặc cùng lúc nghiệm thu)

9. **C4: lịch rotate token định kỳ** — cần Owner quyết chu kỳ.
10. **A8: định nghĩa ops log** — vị trí + định dạng + bắt đầu dùng.
11. **D8: ghi tên người trực + kênh liên hệ escalation** xuống văn bản.
12. **B5: restore drill trên backup production đầu tiên** — ngay sau
    backup đầu tiên, so counts, ghi lại; sau đó drill hàng tháng.
13. **E5: load test / xác nhận sizing host** — ước tính hiện tại
    (2 vCPU / 2 GB / 20 GB) chưa được đo tải xác nhận.
14. **F5: chạy lại OSV audit trên đúng commit triển khai.**
15. **H2/H3: thực hành snapshot pre-deploy + giữ `dist.prev/`** ở
    lần deploy đầu tiên (không thể kiểm chứng trước khi có deploy).
16. **A7: verify retention job chạy sau 24 h đầu trên production.**

## 11. Đếm mục

| Trạng thái | Số mục | Các mục |
|---|---|---|
| ĐẠT | 32 | A1, A2, A5, A6, B1, B6, C3, C5, C6, C7, D1, D2, D3, D5, D6, D7, E1, E2, E3, E4, E6, F1, F2, F5, F6, G1, G2, G3, G4, G5, H1, I6 |
| MỘT PHẦN | 5 | A4, B4, B5, D8, H4 |
| CHƯA ĐẠT | 15 | A3, A8, B2, B3, B7, B8, C1, C2, C4, D4, I1, I2, I3, I4, I5 |
| CHƯA KIỂM CHỨNG | 6 | A7, E5, F3, F4, H2, H3 |
| **Tổng** | **58** | |

Kiểm tra chéo: A(8) + B(8) + C(7) + D(8) + E(6) + F(6) + G(5)
+ H(4) + I(6) = 58; 32 + 5 + 15 + 6 = 58. ✓

## 12. Tham chiếu

- `docs/deployment/operations.md` — vận hành hàng ngày, runbook, escalation.
- `docs/deployment/production.md` — triển khai, D-1–D-9, §2 assessment, §6 rollback, §7 go-live checklist.
- `docs/recovery/backup-restore.md` — nguyên tắc backup, rotation.
- `docs/recovery/vm-replacement-drill-plan.md` — plan drill VM thật (chưa chạy).
- `docs/recovery/recovery-verification.md` — bằng chứng phục hồi M5 (S1–S7).
- `docs/benchmark/milestone-5-acceptance.md` — nghiệm thu chức năng MVP (§0 M-1/M-2/M-3, §5 quyết định Owner 2026-12-08 13:09).
- `docs/benchmark/milestone-5-responsive.md` — real-browser check 25/25 PASS.
- `docs/benchmark/reuse-measurements.md` — đo latency/wake với real harness.
- `docs/specification.md` §8 (A1–A14), §9 (open points).
- ADR: 0005 (retention 7 ngày), 0011 (serialisation + fallback 60 s — một phần bị ADR-0014 thay thế), 0012 (lease renewal), 0013 (admin thread metadata), 0014 (harness stdout protocol), 0015 (admin 120 / agent 60 req/min).
- `docs/api/rest.md` — contract (§2 rate limit, §5.5 admin threads, §5.8 break-glass).
- `AGENTS.md` — quy tắc branch, commit, review, before-merge.
- `scripts/backup-rotate.sh` + `scripts/backup-rotate.test.sh` (21/21).

## 13. Quality Gate QG-7 — Independent Technical Review (ghi chú)

QG-7 được formalised 2026-12-08 (`docs/standards/quality-gates.md`).
Gate này chạy trước nghiệm thu production, không chạy trên từng
change.

**Lần chạy đầu tiên — Codex independent technical review,
2026-12-08 (7.2/10), findings 4.1–4.9:**

- Mọi finding đã được kiểm chứng độc lập với source (4.9 một phần);
  không có false positive.
- 7 branch sửa lỗi đã merge vào main `09987e4`, kiểm chứng lại
  trên main sau mỗi merge (lint sạch, build pass, unit API 176/176,
  web 68/68): `cr/queue-ack-lease` (4.1+4.2, merge `f02cb69`),
  `cr/dm-thread-invariant` (4.3, merge `4844547`),
  `cr/audit-atomicity` (4.4, merge `be5d302`),
  `cr/retention-sql` (4.5, merge `aafc2cf`),
  `cr/security-hardening` (4.7, merge `83fa441`),
  `cr/docs-boundaries` (4.6+4.9, merge `97c2e6c`),
  `cr/packaging` (4.8, merge `09987e4`).
- 1 merge-interaction fix trên main (`8f1b793`): spec 4.4 phải
  stub `RetentionService` mà merge 4.5 thêm vào constructor
  `AdminService`.
- Tiêu chuẩn đi kèm: Engineering Standard v1.1 (ES-14–ES-20),
  Development SOP v1.1 (SOP-13), ADR-0017 (concurrency 4.1–4.4),
  ADR-0018 (hardening & packaging 4.7–4.8).
- Việc còn mở sau remediation (cần Owner quyết định, xem
  `~/workspace/operations/agent-state/tasks/CODE-REVIEW-REMEDIATION-2026-12-08.md`
  §5): redeploy trial sau phê duyệt (kèm migration 4.3 + build
  4.8b), kiểm chứng header live 4.7 sau redeploy, `docker build`
  đầy đủ trên docker host.
