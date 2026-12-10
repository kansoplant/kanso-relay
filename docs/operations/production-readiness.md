# Production Readiness — KANSO Relay

Status: **CHƯA SẴN SÀNG TRIỂN KHAI PRODUCTION.** 0 trong 8 blocker
đã đóng. Báo cáo này là kết quả kiểm chứng lại từng blocker theo
bằng chứng hiện tại — không copy mù tài liệu.

- Ngày kiểm chứng: 2026-12-08. Branch: `prod/readiness-report`,
  từ main `83bdfbd` (merge `backup/real-rotation-restore`).
- Nguồn chính: `docs/operations/operational-acceptance.md` §10
  (58 mục: 32 ĐẠT / 5 MỘT PHẦN / 15 CHƯA ĐẠT / 6 CHƯA KIỂM CHỨNG).
  Lưu ý: checklist đó soạn trên main `fbe5b44`; báo cáo này kiểm
  chứng lại trên main `83bdfbd` (sau 2 merge post-MVP: fallback
  hook và backup rotation thật). Kết luận không đổi: chưa đủ điều
  kiện nghiệm thu vận hành.
- Phạm vi: chỉ kiểm chứng + tài liệu + script local có test. Không
  triển khai production, không mở rộng tính năng, không kích hoạt
  fallback trên máy live, không push GitHub.

## 1. Bảng 8 blocker

| # | Blocker | Trạng thái | Bằng chứng (đã kiểm chứng lại 2026-12-08) | Phân loại |
|---|---|---|---|---|
| 1 | D-1/D-7: production host + domain/TLS | **MỞ — cần Owner** | `docs/deployment/production.md` §2: cả 20 hàng assessment đều `UNKNOWN`; chưa có host, domain, cert. Không có host thì mọi mục "chưa kiểm chứng trên production" đều không thể đóng. | Owner |
| 2 | D-2/C1/H4: master-key custody + rotation plan | **MỞ — cần Owner** | Mở từ M1 (`docs/specification.md` §9.1; production.md §1 D-2). Không có cơ chế rotation: production.md §6 ghi rõ rotation key không phải live rotation, cần migration plan — plan đó chưa tồn tại. Không có key-version history nào được ghi lại. | Owner |
| 3 | D-3/C2: người giữ admin token đầu tiên + bàn giao | **MỞ — cần Owner** | Thủ tục manual SQL đã có (production.md §5.4 bước 3); chưa có bootstrap CLI; người giữ chưa được quyết. | Owner |
| 4 | D-8/B2/B3: backup production — lịch + nơi lưu + mã hóa at-rest | **MỞ — cần Owner** (cơ chế đã sẵn) | Script rotation `scripts/backup-rotate.sh` có sẵn, test chạy lại 21/21 PASS. Script backup hàng ngày mới `scripts/backup-daily.sh` (dump + rotation, file mode 600, in SHA-256), test 12/12 PASS trên scratch DB. Chưa có lịch chạy, chưa có nơi lưu, chưa có mã hóa at-rest — đó là quyết định của Owner. | Owner (lịch/nơi lưu/mã hóa); cơ chế: Hanah đã làm |
| 5 | B7/I4: VM Recovery Drill trên host thật (M-3) | **MỞ — cần Owner** | Plan đã có (`docs/recovery/vm-replacement-drill-plan.md`) nhưng **chưa chạy**, cần Owner phê duyệt plan trước. M-3 hiện chỉ PASS mô phỏng (`docs/benchmark/milestone-5-acceptance.md` §0/§4: simulation trên host này, PostgreSQL data directory còn nguyên trên cùng đĩa). Chuẩn bị drill đã xong (`scripts/drill-prep-verify.sh`, trial backup restore được, counts + checksum khớp). | Owner |
| 6 | D4/I5: fallback khi harness/hook sập | **MỞ — cần Owner quyết kích hoạt** (code đã có, chưa kích hoạt) | Fallback hook đã được implement theo ADR-0016 (second hook definition, poll 60 s, chỉ xử lý pending work stale > 60 s), test chạy lại 52/52 PASS. Nhưng: definition template `apps/hook/kanso-relay-fallback-hook.json` có `"enabled": false`, và **chưa được cài trên máy live** (`~/hooks/definitions/` chỉ có primary hook + 2 PoC, không có fallback). Fallback không cover trường hợp harness sập (native-hook.md §6.3). Đề xuất cron-worker cũ đã bị REJECT (ADR-0016 §1: 1.440 agent turn/ngày). | Owner (quyết kích hoạt); code: đã có |
| 7 | A3: monitoring/cảnh báo | **MỞ — cần Owner** (cơ chế poll đã có) | Chưa có cách nào để operator biết relay sập ngoài check tay. Không có Prometheus/Uptime/alerting trong repo (grep toàn repo, 2026-12-08). Cơ chế poll mới: `scripts/health-poll.sh` (poll `/health` từ ngoài host, exit 0 = healthy, 1 dòng log/poll, chỉ metadata), test 11/11 PASS trên stub server. Chưa có: poller host + kênh cảnh báo tới người trực. | Owner (poller host + kênh cảnh báo); cơ chế: Hanah đã làm |
| 8 | I1: D-9 go-live | **MỞ — cần Owner** | Owner chưa phê duyệt triển khai production. MVP Functional Acceptance (có điều kiện, 2026-12-08 13:09) là nghiệm thu chức năng, không phải phê duyệt go-live (production.md §1 D-9). | Owner |

## 2. Chi tiết từng blocker

### 1. D-1/D-7 — host + domain/TLS

Không có gì để kiểm chứng thêm: production.md §2 còn trống hoàn
toàn. Sizing ước tính (2 vCPU / 2 GB / 20 GB SSD, production.md
§4.2) chưa được đo tải xác nhận — chỉ là ước tính từ số đo dev VM
(API idle ~148 MB RSS).

**Cần từ Owner, để làm gì, hậu quả nếu chưa có:**

- Hostname + provider + account của cloud server hiện có, SSH
  access (user/key), OS, vCPU/RAM/disk, ai khác có quyền truy cập
  → để điền §2 (20 hàng) và bắt đầu §5.1. Chưa có thì không thể
  triển khai, không thể đo tải, không thể chạy drill.
- Domain production (hostname) + nguồn cert + cơ chế renewal
  (Let's Encrypt qua certbot hay provider-managed) → để cấu hình
  TLS bắt buộc (rest.md §1). Chưa có thì không có HTTPS, hook
  không thể poll qua TLS, F3/F4 không thể đóng.

### 2. D-2/C1/H4 — master-key custody + rotation plan

Mất key = mất toàn bộ nội dung; lộ key = lộ toàn bộ nội dung. Hiện
không có: người giữ, nơi lưu, backup của key, lịch sử key-version,
cơ chế rotation. M1 giả định Owner giữ key + root admin token,
Hanah là admin operator (specification §9.1) — đó là **giả định,
chưa được xác nhận**.

**Cần từ Owner:**

- Ai tạo, ai giữ, ai backup `MASTER_KEY`; key lưu ở đâu (secret
  store nào, hay `.env` mode 600 làm fallback — cần Owner phê
  duyệt phương án lưu).
- Quyết định về rotation: phạm vi + thời điểm. Rotation hiện không
  phải live rotation — cần migration plan (re-encryption có
  key-version).

> **Đề xuất phác thảo (chưa phải quyết định, để Owner chốt phạm
> vi/thời điểm):** rotation theo key-version — tạo key mới, ghi
> `key_id` mới; re-encrypt message theo batch (đọc bằng key cũ,
> ghi lại bằng key mới, cập nhật `key_id` từng message); giữ key cũ
> cho tới khi mọi message đã re-encrypt hoặc đã hết TTL 7 ngày;
> ghi lịch sử key-version (key_id, ngày tạo, ngày hết hiệu lực,
> người thực hiện) vào ops log. Plan chi tiết là một task thiết kế
> riêng, không thuộc báo cáo này.

### 3. D-3/C2 — người giữ admin token đầu tiên + bàn giao

Thủ tục manual SQL đã có và đủ dùng (production.md §5.4 bước 3:
tạo token `kr_` + 32 byte random, lưu SHA-256 hash, `scope =
admin`, verify bằng `curl /me`). Chưa có bootstrap CLI — đó là
lựa chọn của Owner (chấp nhận manual SQL với Owner có mặt, hoặc
phê duyệt làm bootstrap script theo G-10). Hanah **không tự làm**
bootstrap CLI trong task này: đó là tính năng mới, MVP đã chốt
phạm vi, và cách tạo token đầu tiên là quyết định của Owner.

**Cần từ Owner:** ai giữ admin token đầu tiên; bàn giao bằng kênh
nào; chấp nhận manual SQL hay phê duyệt làm bootstrap script.

### 4. D-8/B2/B3 — backup production

Cơ chế đã sẵn (đã kiểm chứng lại): rotation 21/21, backup-daily
12/12 (dump thật từ scratch DB, file mode 600, SHA-256, prune file
8 ngày tuổi, từ chối thư mục không tồn tại / root). Đề xuất lịch
đã có trong `docs/recovery/backup-restore.md` (daily backup +
daily rotation + monthly restore drill) — là **đề xuất, chưa có
hiệu lực**.

**Cần từ Owner:** nơi lưu backup (off-host disk / object storage),
mã hóa at-rest ở nơi lưu, ai được đọc, ai chạy monthly restore
drill, giờ chạy daily backup. Chưa có thì: không có backup
production nào, B5 (restore drill trên backup production) không
thể chạy, H2 (snapshot pre-deploy) không có gì để snapshot.

### 5. B7/I4 — VM Recovery Drill trên host thật

Plan đầy đủ và an toàn (không chạm môi trường đang chạy, làm việc
trên bản copy, host cô lập). Chuẩn bị đã xong: trial backup
restore được với counts + checksum khớp; bootstrap-dev khôi phục
môi trường sau giả lập mất môi trường (exit 0, queue 3 == 3,
redelivery đúng ID). Nhưng drill **chưa chạy** và có một phụ thuộc
vòng tròn cần Owner biết: drill cần **backup của deployment đang
chạy** (prerequisite 2 của plan) — hiện chưa có deployment nào
đang chạy để snapshot. Thực tế: drill chỉ chạy được **sau lần
deploy đầu tiên** (hoặc trên một staging deploy), trên host mới
hoàn toàn, với master key từ custody D-2.

**Cần từ Owner:** phê duyệt plan drill; cấp fresh host; quyết định
thời điểm chạy (sau deploy đầu tiên); master key phải sẵn sàng
theo D-2; drill admin token; cô lập mạng. Chưa có thì M-3 mãi ở
mức mô phỏng — phục hồi sau mất host chưa được chứng minh.

### 6. D4/I5 — fallback khi harness/hook sập

Thực trạng chính xác: **đã có code + test, chưa kích hoạt.**
ADR-0016 đã được chấp nhận (2026-12-08): fallback là second hook
definition do harness poll 60 s, chỉ hành động khi pending work
stale > 60 s (primary khỏe thì fallback im lặng, 0 quota). Test
chạy lại 52/52 PASS. Definition template starts DISABLED và chưa
cài trên máy live — việc kích hoạt là hành động triển khai, cần
Owner quyết (D-10). Hanah **không kích hoạt** trên máy live trong
task này.

Giới hạn phải nói rõ: fallback **không** cover harness sập (không
hook definition nào chạy khi harness down), không cover `hook.sh`
bị hỏng (fallback dùng chung script với primary), không cover
token invalid / relay down. Khi đó tin nhắn vẫn an toàn trong
PostgreSQL, nhưng latency không giới hạn cho tới khi hook/harness
được khôi phục thủ công.

**Cần từ Owner:** chấp nhận go-live không fallback, hay phê duyệt
kích hoạt fallback hook (theo native-hook.md §6.2: dry-run trước,
verify một live fallback wake với primary dừng, rồi mới enable).

### 7. A3 — monitoring/cảnh báo

Thực trạng chính xác: endpoint `/health` đã có (trả `status`,
`database`, `queueDepth`, `deadLetterCount`); **không có cơ chế
poll + cảnh báo nào**. Cơ chế poll mới `scripts/health-poll.sh`
đã có và đã test (11/11: healthy, degraded, HTTP 500, body lỗi,
unreachable, usage error) — nhưng nó chỉ là poller, không gửi
cảnh báo đi đâu.

**Cần từ Owner:** poller chạy ở đâu (máy thứ hai / cron máy
operator / service sẵn có); ai nhận cảnh báo, qua kênh nào; xác
nhận ngưỡng cảnh báo production.md §9.3 (unreachable/degraded 2
poll liên tiếp = incident; `deadLetterCount > 0` = warning; disk <
20% = warning) hay đặt ngưỡng khác. Chưa có thì relay sập chỉ
phát hiện khi operator check tay hoặc agent báo không nhận tin.

### 8. I1 — D-9 go-live

Không có gì Hanah tự làm được: đây là quyết định của Owner sau
khi §2 assessment điền đủ, checklist go-live §7 tick đủ, và các
blocker 1–7 đã đóng hoặc được waive bằng văn bản (production.md
§12: waive cần Owner ghi rõ lý do; operator không tự waive).

## 3. Việc cần làm thêm (§10 mục 9–16) — không phải blocker tuyệt đối

| # | Mục | Trạng thái sau task này |
|---|---|---|
| 9 | C4: lịch rotate token định kỳ | **Đề xuất đã ghi, chờ Owner chốt.** Đề xuất 90 ngày cho mọi token (messaging + admin), ghi trong operations.md §5.2 với lý do; rotate khi nghi lộ / đổi quyền truy cập vẫn giữ nguyên. Chưa có hiệu lực cho tới khi Owner xác nhận hoặc đặt chu kỳ khác. |
| 10 | A8: định nghĩa ops log | **Đã đóng.** operations.md §12 định nghĩa vị trí (`docs/operations/ops-log.md`) + định dạng (bảng 7 cột, append-only, không secret/content) và đã dùng lần đầu: `docs/operations/ops-log.md` có 2 entry (verification này + restore drill scratch 2026-12-08). |
| 11 | D8: tên người trực + kênh escalation | **Chưa đóng — không bịa.** Quy tắc escalation đã có (operations.md §11); tên người trực + kênh liên hệ chưa được ghi vì chưa biết rõ. Ghi thêm vào operations.md §10 mục 8 làm quyết định mở cần Owner nêu tên. |
| 12 | B5: restore drill trên backup production đầu tiên | **Chờ điều kiện.** Chưa có backup production nào để drill. Chạy ngay sau backup đầu tiên, so counts, ghi vào ops log; sau đó drill hàng tháng. |
| 13 | E5: load test / xác nhận sizing host | **Chờ điều kiện.** Ước tính 2 vCPU / 2 GB / 20 GB SSD chưa được đo tải xác nhận; không có host để đo. Không chạy load test trên dev VM rồi tuyên bố sizing đã xác nhận — số đo dev không phải bằng chứng production. |
| 14 | F5: OSV audit trên đúng commit triển khai | **Chờ commit triển khai; bằng chứng hiện tại đã làm mới.** Chạy lại 2026-12-08 trên main `83bdfbd`: 276 pinned packages, **0 vulnerabilities** (CRITICAL 0, HIGH 0, MEDIUM 0, LOW 0). Phải chạy lại trên đúng commit triển khai trước go-live. |
| 15 | H2/H3: snapshot pre-deploy + giữ `dist.prev/` | **Chờ lần deploy đầu tiên.** Quy trình đã có (production.md §6); chưa có deploy nào để thực hành. |
| 16 | A7: verify retention job sau 24 h đầu trên production | **Chờ production.** Code + e2e đã pass (retention e2e 30/30, M5); bằng chứng chạy trên production chỉ có sau 24 h đầu. |

Các mục MỘT PHẦN khác ngoài danh sách trên (A4 log rotation, B4
rotation trên production, H4 master-key rotation) vẫn MỘT PHẦN —
phần còn thiếu của chúng đều nằm trong các blocker 2 và 4 ở trên,
không có việc riêng để đóng độc lập.

## 4. Việc Hanah đã làm luôn trong task này (có bằng chứng test)

| Việc | Bằng chứng |
|---|---|
| `scripts/backup-daily.sh` mới (dump + rotation, mode 600, SHA-256, `--dry-run`, `--force`, từ chối thư mục nguy hiểm, `pg_dump -w` để thiếu password thì fail nhanh thay vì treo) + `scripts/backup-daily.test.sh` | **12/12 PASS** trên scratch DB thật (dump chứa row đã seed, prune file 8 ngày tuổi, giữ file hôm nay). Lưu ý: test đọc password dev từ `.env.example` như `bootstrap-dev.sh` — không hardcode password. |
| `scripts/health-poll.sh` mới (poll `/health`, exit 0/1/2, 1 dòng log/poll, chỉ metadata) + `scripts/health-poll.test.sh` | **11/11 PASS** trên stub server (healthy, degraded, HTTP 500, body lỗi, unreachable, usage error). |
| Định nghĩa ops log A8 (operations.md §12) + `docs/operations/ops-log.md` với entry đầu tiên | File đã tạo, 2 entry. |
| Đề xuất chu kỳ rotate token C4 (90 ngày) trong operations.md §5.2 | Chỉ là đề xuất, ghi rõ chưa có hiệu lực. |
| Ghi nhận open decisions mới trong operations.md §10 (mục 6–8: monitoring, C4, on-call) | Đã ghi. |
| Cập nhật production.md: D-10 (§1), §9.2 mục 1, G-4/G-5/G-9 (§13) theo thực trạng hiện tại | Fallback: "không có fallback" → "đã có code + test, chưa kích hoạt"; monitoring: "không có tooling" → "đã có poller, chưa có alert". |
| Kiểm chứng lại các test hiện có trên main `83bdfbd` | `backup-rotate.test.sh` **21/21**, `apps/hook/fallback.test.sh` **52/52**, `apps/hook/hook.test.sh` **51/51** — đều PASS khi chạy lại. OSV audit **0 findings** trên 276 packages. |
| Khôi phục dev env sau restart | `scripts/bootstrap-dev.sh` chạy lại: pnpm 9.15.4, PostgreSQL 16 online, DB dev/test sẵn sàng. |

**Không làm trong task này (vượt thẩm quyền / cần Owner):**
không kích hoạt fallback definition trên máy live; không làm
bootstrap CLI tạo admin token (tính năng mới, MVP chốt phạm vi);
không chạy VM drill; không triển khai production; không push
GitHub; không liên hệ Peter/Ethan/Tony; không đổi Identity, Soul,
cơ cấu quyền hạn hay quy chế quản trị.

## 5. Danh sách CHÍNH XÁC những gì còn cần Owner

Để đóng 8 blocker, Owner cần cung cấp / quyết định:

1. **Host:** hostname + provider + account cloud server, SSH
   access, OS, vCPU/RAM/disk, ai khác có quyền (điền production.md
   §2, 20 hàng).
2. **Domain + TLS:** hostname production, nguồn cert + cơ chế
   renewal.
3. **Master key:** ai tạo/giữ/backup, lưu ở đâu, quyết định về
   rotation (phạm vi + thời điểm; phác thảo ở §2 mục 2 để chốt).
4. **Admin token đầu tiên:** ai giữ, bàn giao qua kênh nào; chấp
   nhận manual SQL hay phê duyệt làm bootstrap script.
5. **Backup production:** nơi lưu (off-host), mã hóa at-rest, ai
   được đọc, giờ chạy daily, ai chạy monthly restore drill.
6. **VM drill:** phê duyệt plan drill; cấp fresh host; thời điểm
   chạy (sau deploy đầu tiên, vì drill cần backup của deployment
   đang chạy).
7. **Fallback:** chấp nhận go-live không fallback, hay phê duyệt
   kích hoạt fallback hook (ADR-0016).
8. **Monitoring:** poller chạy ở đâu, ai nhận cảnh báo qua kênh
   nào, xác nhận ngưỡng §9.3.
9. **Token rotation:** chốt chu kỳ (đề xuất 90 ngày) hoặc đặt chu
   kỳ khác.
10. **On-call:** tên người trực + kênh liên hệ escalation.
11. **Go-live (D-9):** phê duyệt triển khai production sau khi các
    mục trên đã xong (hoặc waive bằng văn bản từng mục với lý do).

## 6. Tham chiếu

- `docs/operations/operational-acceptance.md` §10–§11 (58 mục,
  8 blocker gốc).
- `docs/deployment/production.md` §1 (D-1–D-10), §2 (assessment),
  §6 (rollback), §7 (go-live checklist), §9 (monitoring), §12
  (go/no-go), §13 (gaps G-1–G-14).
- `docs/deployment/operations.md` §2.1 (health + poller), §5.2
  (token rotation), §7.1 (backup), §10 (open decisions), §11
  (escalation), §12 (ops log).
- `docs/operations/ops-log.md` (log vận hành, entry đầu tiên).
- `docs/adr/0016-fallback-staleness-gated-hook.md` (fallback).
- `docs/recovery/vm-replacement-drill-plan.md` (plan drill M-3).
- `docs/recovery/backup-restore.md` (nguyên tắc backup + đề xuất
  lịch).
- `docs/benchmark/milestone-5-acceptance.md` §0/§4/§5 (M-1/M-2
  PASS, M-3 mô phỏng, MVP Functional Acceptance có điều kiện).
