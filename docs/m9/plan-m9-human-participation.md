# KANSO Relay M9 — Kế hoạch triển khai theo lát cắt

**Trạng thái:** kế hoạch để Codex rà soát, Owner duyệt phạm vi trước khi giao
đội code. Đặc tả đi kèm: `spec-m9-human-participation.md`.
**Cách làm giữ nguyên quy trình đang chạy:** đội Hanah code, Codex rà soát độc
lập và hỗ trợ triển khai trial trên máy Windows; mỗi PR qua CI, Owner duyệt
gộp và triển khai; kiểm chứng giao diện bằng trình duyệt thật, ảnh chụp mô
phỏng phải gắn nhãn dữ liệu mô phỏng.

## 1. Thư viện xác thực — đã chốt 2026-12-18 (sản phẩm SME)

Owner chốt: **Better Auth 1.7.30 nhúng** (đúng phiên bản spike lát cắt 0,
Codex duyệt conditional-go) + thiết kế đa doanh nghiệp (organization/
tenant) và ranh giới OIDC ngay từ lõi, chấp nhận ngoại lệ mã phiên lưu
nguyên văn kèm lớp giảm rủi ro cho nội bộ/trial, đánh giá lại trước
production/bán bản dùng chung cho khách ngoài (đặc tả mục 3A). So sánh ba
đường Better Auth/Keycloak/Zitadel trên ba hình thức triển khai SME
(dùng chung, bản riêng, cài máy khách) đã trình Owner cùng ngày:
Keycloak để dành gắn sau qua ranh giới OIDC cho khách lớn cần SSO/LDAP/
chuẩn phiên doanh nghiệp; Zitadel loại vì nghĩa vụ giấy phép AGPL-3.0
khi bán sản phẩm đóng. Bảng dưới giữ làm hồ sơ đánh giá.

Tiêu chí: mã nguồn mở đã kiểm chứng, tự host trên hạ tầng mình, email+mật
khẩu và Google OAuth trong cùng một nền, hai lớp TOTP sẵn, quản lý phiên/thu
hồi từng thiết bị, chạy được với NestJS + PostgreSQL hiện tại, không tự chế
cơ chế mật khẩu/phiên/hai lớp.

| Lựa chọn | Điểm mạnh | Điểm yếu/rủi ro |
|---|---|---|
| **Better Auth** | TypeScript, tự host; email+mật khẩu, Google, TOTP hai lớp, phiên/thu hồi thiết bị, liên kết tài khoản cùng email đều có sẵn; hợp stack NestJS/PostgreSQL; đang phát triển tích cực | Tuổi đời ngắn hơn Keycloak; tích hợp NestJS qua handler cần spike kiểm chứng; mô hình bảng theo thư viện, phải ánh xạ sang vai/quyền Relay |
| Keycloak | Máy chủ danh tính trưởng thành, chuẩn doanh nghiệp, hai lớp/SSO đầy đủ | Thêm một hệ thống nặng riêng phải vận hành, sao lưu, nâng cấp; quá khổ cho nội bộ hiện nay; giao diện đăng nhập khó khớp token KANSO |
| Auth.js (NextAuth) | Phổ biến, nhiều nhà cung cấp OAuth | Thiên về Next.js; đăng nhập mật khẩu và hai lớp không phải thế mạnh sẵn, dễ phải tự ghép thêm — trái nguyên tắc không tự chế |

Lucia không đưa vào vòng chọn: dự án đã ngừng phát triển theo hướng thư viện
hoàn chỉnh, dùng tiếp là tự gánh bảo trì xác thực.

Kết quả spike lát cắt 0: đạt có điều kiện — ba lớp bọc Relay bắt buộc
(trần hết hạn tuyệt đối mọi route, step-up gắn phiên và vòng đời xóa
bằng chứng, cổng TOTP cho phiên Google đặc quyền gồm đăng ký hai lớp cho
người chỉ có Google ở chế độ chỉ-đăng-ký); tiêu chí lưu băm mã phiên
không đạt tự nhiên và thành ngoại lệ Owner chấp nhận (đặc tả mục 3A.4).
Google thật, chuỗi nginx/Cloudflare thật và tương thích PostgreSQL 16
(bản trial) là cổng kiểm chứng trước triển khai, ghi ở lát cắt 1/8.

## 2. Dịch vụ gửi thư (Owner duyệt riêng)

Chỉ cần gửi lời mời và đặt lại mật khẩu, lượng thư nhỏ.

| Lựa chọn | Nhận xét |
|---|---|
| Resend | Dễ gắn, thư giao dịch tốt, có gói miễn phí đủ cho trial; chính thức gắn tên miền KANSO |
| Amazon SES | Rẻ nhất khi lượng lớn, nhưng thủ tục mở gửi và cấu hình nặng hơn nhu cầu hiện nay |
| SMTP sẵn có của tên miền | Không thêm dịch vụ, nhưng giới hạn gửi và độ tin cậy vào hộp thư kém hơn dịch vụ chuyên thư giao dịch |

**Đề xuất:** trial dùng Resend (hoặc SMTP sẵn có nếu Owner muốn không thêm
tài khoản), chính thức gắn tên miền KANSO với SPF/DKIM/DMARC. Đăng ký dịch
vụ/chi phí là quyết định riêng của Owner; code chỉ qua một adapter gửi thư
duy nhất nên đổi dịch vụ không đổi mô hình danh tính.

> **Đã chốt 2026-12-20:** Resend gói miễn phí cho trial, tên miền phụ
> `cucmamxoi.com`, SMTP thay thế được bằng cấu hình; dự phòng mã xem tạm
> `kv_` 7 ngày tắt-nhưng-khôi-phục-được. Quyết định, lý do, 5 điểm review
> bắt buộc và runbook cắt chuyển ghi tại
> [`slice4-activation-spec.md`](slice4-activation-spec.md) — tài liệu chuẩn
> của lát cắt 4 và lịch sử quyết định để tra cứu.

## 3. Lát cắt và thứ tự PR

Mỗi lát cắt một PR độc lập rà soát được; không gộp nhiều lát cắt vào một PR.
Ước lượng là thứ tự phụ thuộc, không phải cam kết thời gian.

### Lát cắt 0 — Spike thư viện xác thực (không lên trial, dữ liệu mô phỏng)
- Ghim phiên bản thư viện cụ thể (pinned version) trong báo cáo spike; kết
  quả chỉ có giá trị cho đúng phiên bản đó, nâng phiên bản phải kiểm lại
  các tiêu chí bảo mật.
- Dựng trên dữ liệu mô phỏng/tài khoản giả, không sao chép dữ liệu trial.
  Tích hợp thật với NestJS (handler/adapter của thư viện trên nền
  Express của Nest), sau nginx + Cloudflare như trial: kiểm chứng
  `trust proxy`, origin được phép, CSRF và thuộc tính cookie
  (`HttpOnly`/`Secure`/`SameSite`) qua đúng đường proxy đó, gồm callback
  Google.
- **Tiêu chí đạt/không đạt, từng mục có bằng chứng kiểm thử:**
  1. Đăng nhập mật khẩu + Google cùng email thành một người; Google lạ
     không tự tạo tài khoản; đăng ký tự do bị chặn ở máy chủ.
  2. Token phiên chỉ lưu dạng băm ở máy chủ (kiểm tra trực tiếp bản ghi).
     **Kết quả: không đạt tự nhiên** (thư viện lưu nguyên văn) — Owner
     chấp nhận ngoại lệ kèm lớp giảm rủi ro và cổng đánh giá lại trước
     production/khách ngoài (đặc tả mục 3A.4); không xây lớp băm tự chế.
  3. Thu hồi phiên/khóa tài khoản có hiệu lực ngay ở yêu cầu kế tiếp;
     không bộ nhớ đệm cookie/phiên cũ giữ quyền sau thu hồi.
  4. Trần hết hạn tuyệt đối của phiên hoạt động ngoài hạn không dùng.
  5. Bằng chứng xác nhận lại (step-up) phải mới trong thời gian ngắn;
     dấu cũ không tái dùng được cho thao tác nhạy cảm.
  6. TOTP bắt buộc theo vai, gồm step-up cho phiên Google đặc quyền —
     hoặc bằng chứng cổng bảo đảm nhà cung cấp kiểm chứng được nếu đề
     xuất bỏ step-up (mặc định vẫn là Relay step-up, đặc tả mục 4.2).
  7. Toàn bộ route xác thực của thư viện được liệt kê; route ngoài đặc tả
     tắt/chặn được và có kiểm thử phủ định; vai không nhận từ client.
  8. Migration của thư viện chạy qua TypeORM migrations, `synchronize`
     tắt; không vỡ kiểm tra quyền Monitor hiện nay.
- Kết quả: báo cáo đạt/không đạt từng tiêu chí kèm bằng chứng; Owner đã
  chốt thư viện + ngoại lệ mã phiên ngày 2026-12-18 (mục 1).

### Lát cắt 1 — Nền danh tính đa doanh nghiệp + cổng bảo mật (backend, trước mọi kích hoạt)
- **Đa doanh nghiệp từ lát cắt này:** bảng organization/thành viên theo
  doanh nghiệp, `tenant_id` trên dữ liệu người/cuộc/tin/asset/quyền/
  audit, doanh nghiệp mặc định KANSO, phiên gắn doanh nghiệp đang hoạt
  động, token agent thuộc một doanh nghiệp; mọi truy vấn khóa theo
  doanh nghiệp ở máy chủ kèm test chéo doanh nghiệp (đặc tả mục 3A.1).
  Lớp trừu tượng danh tính theo OIDC bọc thư viện nhúng (mục 3A.2) —
  lõi quyền không chạm bảng/API riêng của thư viện.
- Ba lớp bọc Relay từ spike là một phần lát cắt này: trần hết hạn tuyệt
  đối mọi route, step-up gắn phiên + xóa bằng chứng khi thu hồi/đăng
  xuất/hết trần/đổi vai, cổng TOTP phiên Google đặc quyền + chế độ
  chỉ-đăng-ký cho người chỉ có Google. Lớp giảm rủi ro ngoại lệ mã
  phiên (mục 3A.4) kiểm chứng trong lát cắt này: DB không mở mạng
  ngoài, quyền DB tối thiểu, mã hóa sao lưu, quét log không mã phiên.
  Tương thích PostgreSQL 16 (bản trial) kiểm chứng trước triển khai.
- Migration cộng thêm bảng người/phiên/liên kết OAuth theo đặc tả mục 5
  (TypeORM migrations, `synchronize` tắt); đăng nhập/đăng xuất/phiên,
  Google OAuth. Đặt lại mật khẩu chỉ qua adapter thư giả/bắt thư với tài
  khoản mô phỏng; **không ghi log liên kết mời/đặt lại**; trên trial dùng
  chung, đặt lại mật khẩu bị tắt cho tới khi Owner duyệt kênh gửi thư.
- **Cổng bảo mật trong lát cắt này, trước kích hoạt Owner/cắt chuyển:**
  TOTP bắt buộc Owner/admin gồm step-up phiên Google, thu hồi phiên từng
  thiết bị, xác nhận lại thao tác nhạy cảm — đều có kiểm thử.
- Chặn đăng ký tự do ở máy chủ; vai mặc định không cấp quyền gì; kiểm thử
  phủ định mọi route thư viện.
- Kiểm thử: cùng email một người, Google lạ bị từ chối, thu hồi có hiệu
  lực ngay yêu cầu kế tiếp, giới hạn tốc độ, lỗi không lộ tồn tại tài
  khoản, log không chứa URL token.

### Lát cắt 2 — Mời thành viên và giao diện Thành viên
- API mời/gửi lại/thu hồi/nhận mời; quyền gán sẵn theo cuộc; audit. Nhận/
  gửi lại/thu hồi nguyên tử; gửi lại vô hiệu liên kết cũ ngay; liên kết
  Google sau xác minh sở hữu email; callback OAuth gắn chặt lời mời đang
  chờ; không vai Owner qua trường client.
- **Backend đã làm (2026-12-19, chưa gộp/triển khai):** API
  `/identity/invites` + `/identity/members` (chỉ đọc) + nhận mời mật
  khẩu/Google, outbox thư giao dịch (payload mã hóa AES-256-GCM bằng
  `IDENTITY_OUTBOX_KEY`, token chỉ lưu băm, thử lại có giới hạn, trạng
  thái thư hiện trên invite, adapter sink mặc định), Owner mời mọi vai
  qua cổng step-up, Admin được ủy quyền chỉ participant/monitor, grant
  gán sẵn chỉ Owner tới khi ADR-0023 được duyệt. Chi tiết hợp đồng:
  `docs/api/rest.md` §5.12. Giao diện Thành viên/nhận mời là phần còn
  lại của lát cắt này.
- Giao diện Cài đặt > Thành viên + cửa sổ mời + trang nhận lời mời, token/
  component dùng chung, điện thoại hẹp không tràn.
- Thư mời kiểm thử qua adapter giả/tài khoản mô phỏng; gửi thư thật chỉ
  bật khi Owner duyệt dịch vụ gửi thư. Chưa mời người thật trước cổng
  bảo mật lát cắt 1.

### Lát cắt 3 — Vai, quyền xem và mô hình principal/phân phối
- Bốn vai, kiểm tra quyền ở máy chủ cho Monitor/Messages; Owner mặc định
  xem mọi cuộc agent–agent kèm audit; người khác theo grant.
- **Quản lý thành viên/grant đã làm (2026-12-19, chưa gộp/triển khai):**
  capability từ máy chủ, bộ chọn cuộc (tìm/lọc/phân trang phía máy chủ),
  mời Monitor bắt buộc ≥1 cuộc, cấp/thu hồi grant Owner-only (lý do + hạn,
  không tự cấp, cảnh báo grant cuối), đổi vai/khoá-mở/thu hồi phiên người
  khác với bảo vệ Owner cuối, header Monitor nút hình người thêm người
  quan sát + tab Thông tin danh sách người quan sát; Messages để Slice 6.
  Hợp đồng: `docs/api/rest.md` §5.12. **Mô hình principal/phân phối và
  tách lưu trữ dưới đây CHƯA làm** — vẫn là cổng chặn trước Slice 5/6.
- Mô hình principal expand-only + phân phối cho người nhận là người theo
  đặc tả mục 5.1 (sender/asset owner/membership/idempotency/DTO/fanout,
  không hàng đợi/ACK/TTL cho người) — **cổng chặn trước lát cắt gửi tin
  và tạo nhóm**. Gồm migration expand có phiên bản nới NOT NULL
  `messages.sender_agent_id`/`assets.owner_agent_id`/
  `thread_members.agent_id` + CHECK nhất quán principal/cột agent, và
  kiểm thử đủ ma trận triển khai/tương thích/quay lui (code cũ+schema
  mới, cấm code mới+schema cũ, ghi người tắt sau cờ, quay lui bằng tắt
  cờ + forward-fix) trước khi bật ghi của người.
- Tách lưu trữ theo đặc tả mục 5.2: TTL vận chuyển chỉ áp hàng đợi agent,
  ACK không xóa tin/asset dùng chung; kiểm thử hồi quy cuộc hỗn hợp,
  cuộc chỉ có người không người nhận agent và thu gom asset. Chính sách
  lưu trữ dùng chung là cổng quyết định Owner trước lát cắt 5.
- Admin cấp quyền/mời chỉ bật khi ADR-0023 được duyệt; trước đó Owner-only.

### Lát cắt 4 — Kích hoạt Owner và cắt chuyển (sau cổng bảo mật)
- Đặc tả chuẩn: [`slice4-activation-spec.md`](slice4-activation-spec.md)
  (quyết định Owner 2026-12-20, 5 điểm Codex yêu cầu, runbook, lịch sử).
- Chỉ bắt đầu khi lát cắt 1–3 đạt: tạo/kích hoạt tài khoản Owner thật,
  kiểm chứng đăng nhập hai phương thức, khôi phục, phân quyền, audit.
- Ánh xạ grant viewer do Owner xác minh từng grant (viewer_tokens không
  có email), giữ nguyên hạn/thu hồi, không hồi sinh grant chết; chặn cắt
  chuyển nếu người đang hoạt động chưa ánh xạ sẽ mất quyền.
- Thu hồi `owner-monitor-viewer`/`kv_` chỉ sau khi các kiểm chứng trên
  đạt, trong cửa sổ quay lui giới hạn đã định trước.
- Hồ sơ > Bảo mật: đổi mật khẩu, liên kết Google, thiết bị/thu hồi, mã dự
  phòng; khóa tài khoản chặn phiên/quyền ngay.

### Đồng bộ giao diện hai đường xem — Phase 1: Activity cho phiên người (2026-12-21)
- Bối cảnh: giao diện tài khoản thật (cookie) bị rút gọn so với giao diện
  mã xem `kv_` (thiếu cột phải/tab lọc); logic lõi đăng nhập/phân quyền
  giữ nguyên, hai đường dùng chung một giao diện, khác nhau chỉ ở quyền.
  Kế hoạch đồng bộ v0.2 và báo cáo kiểm kê Phase 0 đã được Codex duyệt
  (review tài liệu), Owner chốt phạm vi và cho bắt đầu Phase 1.
- Phase 1 chỉ thêm `GET /human/:mode/:threadId/activity` cho tab Hoạt
  động của cột phải, chưa nối giao diện. Phân quyền đúng bằng mở hội
  thoại (Owner mặc định agent–agent trong tổ chức, người khác cần grant
  còn hiệu lực; sai quyền/cross-tenant/grant thu hồi-hết hạn = 404 không
  lộ tồn tại; vai monitor vào Messages = 403). Audit
  `human.thread.activity_read` ghi trước khi truy vấn dữ liệu hoạt
  động; audit lỗi thì từ chối. Vòng đời grant phía người lấy từ
  `human_thread_grants`, không trộn grant mã xem: người có grant chỉ
  thấy vòng đời grant của chính mình, Owner chỉ thấy projection theo
  đúng cuộc + tổ chức; không trả trường user/token/session.
- **Quyết định hoãn tìm kiếm phía cookie (defer, có chủ đích):** đợt
  đồng bộ này không làm endpoint tìm kiếm metadata cho phiên người.
  Lý do: phần cốt lõi là khung giao diện dùng chung; tìm kiếm phía
  người cần projection quyền riêng (Owner mặc định thấy mọi cuộc
  agent–agent, danh bạ phải loại trừ theo vai) — làm vội dễ nới
  quyền. Phía người ẩn bề mặt tìm kiếm (không nút chết), phía `kv_`
  giữ nguyên tìm kiếm metadata; không đường nào tìm theo nội dung tin
  nhắn. Mở lại khi có lát cắt riêng kèm review phân quyền.
  `directory` capability false ở cả hai đường (endpoint danh bạ trả
  403 cho mã xem, phiên người không có endpoint); menu Directory cũ
  phía mã xem là bề mặt điều hướng tìm kiếm metadata, không gọi
  endpoint danh bạ và không nới quyền của nó.
- Quản lý người quan sát không thuộc đường mã xem (chỉ Bearer): chỉ
  qua giao diện Owner bằng phiên cookie độc lập, mutation giữ
  Owner-only khi ADR-0023 còn draft.

### Lát cắt 5 — Soạn và gửi tin trong Messages
- **Cổng chặn đầu lát cắt:** chính sách lưu trữ tin/asset dùng chung
  (đặc tả mục 5.2) đã được Owner chốt và kiểm thử hồi quy lưu trữ đạt;
  chưa chốt thì chưa bật gửi tin của người.
- Ô soạn, đính kèm qua API asset M7 bằng phiên người, idempotency theo
  principal, trạng thái gửi/lỗi/thử lại, giữ nội dung khi phiên hết hạn.
- Chỉ thành viên cuộc gửi được; người chỉ xem không có ô soạn; Monitor vẫn
  chỉ đọc. Người nhận là người không vào hàng đợi agent.

### Lát cắt 6 — Tạo cuộc trực tiếp và nhóm người–agent
- Tạo cuộc với một/nhiều agent và người, đặt tên nhóm, danh sách theo hoạt
  động mới nhất, avatar nhóm xếp chồng như đặc tả M8.
- Người ngoài cuộc không thấy/không gửi được; audit tạo cuộc và thêm thành
  viên.

### Lát cắt 7 — Thẻ quyết định (decision card)

- **Cổng lưu trữ bắt buộc đầu lát cắt:** chính sách lưu trữ dùng chung
  Owner đã chốt (mục 5.2) phải mở rộng rõ cho hiện vật quyết định và độ
  dài cửa sổ thử lại sau chốt/hết hạn. Hạn thẻ tối đa 30 ngày + thử lại
  cùng khóa dài hơn TTL vận chuyển agent–agent (ACK xóa 24 giờ, chưa ACK
  7 ngày) nên TTL vận chuyển không được xóa tin yêu cầu/trả lời, trạng
  thái thẻ hay bản ghi idempotency trước `max(expires_at, chốt/hủy) +
  cửa sổ thử lại`; nếu chính sách Owner ngắn hơn, máy chủ chặn hạn thẻ
  trong chân trời lưu trữ bảo đảm. Sau mốc bảo đảm, nội dung/idempotency
  xóa theo chính sách nhưng tombstone tối thiểu (`decision_id`, `thread_id` mờ, trạng
  thái cuối, mốc thời gian; không nội dung/principal/khóa idempotency)
  giữ vô thời hạn — hợp đồng
  lưu trữ đã chốt ở đặc tả mục 4.8, không phải lựa chọn triển khai.
  Chưa chốt thì lát cắt này không bắt đầu triển khai.

- Sau lát cắt 5 (soạn/gửi tin) và 6 (tạo cuộc): chuẩn `decision_request`
  có phiên bản schema, tối đa một thẻ/tin, `decision_id` ổn định, giới hạn
  phương án/người quyết định/độ dài, `expires_at` bắt buộc.
- Dịch vụ giải quyết nguyên tử là đường duy nhất tạo `decision_response`
  chính thức; mọi đường nhập (REST/MCP/import/adapter) từ chối tin trả lời
  do client tự soạn. Một giao dịch ghi trạng thái + tin trả lời đã mã hóa
  + fanout + audit metadata mờ; nội dung thẻ không nằm ở bảng phụ/audit/
  activity. Ngữ nghĩa thử lại theo principal+khóa+nội dung, biên hết hạn
  theo đồng hồ DB, hủy thẻ có audit, mã lỗi ổn định (đặc tả mục 4.8).
- Component thẻ dùng chung Messages + Monitor đúng token KANSO; Monitor
  chỉ cho bấm khi người xem thuộc `deciders` còn grant hợp lệ (ngoại lệ
  ghi hẹp ADR-0022/0024), không ô soạn/chữ tự do trong Monitor.
- Fallback là phần văn bản canonical thông thường; kiểm thử phiên bản
  schema/năng lực client cũ.
- Kiểm thử: giả mạo `decision_response`, chéo cuộc, phương án lạ, ngoài
  `deciders`, quyền đã thu hồi, lỗi giao dịch, thử lại sau hết hạn trong cửa sổ thử lại đã cấu hình
  (trả kết quả gốc) và sau cửa sổ (mã lỗi ổn định theo trạng thái cuối,
  không quyết định thứ hai), xung đột khóa, chọn đồng thời, biên `expires_at`, giới hạn; đồng hồ giả lưu
  trữ: thẻ agent–agent hạn 30 ngày qua mốc ACK 24 giờ/7 ngày vẫn còn yêu
  cầu/trạng thái và chọn được, thử lại cùng khóa trong cửa sổ thử lại trả
  kết quả gốc, hiện vật nội dung/idempotency chỉ xóa sau mốc bảo đảm và
  sau khi xóa tombstone vẫn trả lỗi trạng thái cuối vô thời hạn cho
  người gọi đúng cuộc còn quyền truy cập (không `decision_not_found`,
  kể cả thẻ hết hạn chưa chốt), resolve chéo cuộc sau xóa trả
  `decision_not_found` và mất quyền truy cập cuộc trả
  `decision_forbidden` — ràng buộc `thread_id` + quyền truy cập hiện tại
  kiểm tra trước lỗi trạng thái cuối, không rò rỉ trạng thái — hạn vượt
  chân trời
  lưu trữ bị từ chối; kiểm chứng trình duyệt thật desktop + điện thoại hẹp.

### Lát cắt 8 — Kiểm chứng cuối và triển khai trial
- Chạy toàn bộ tiêu chí chấp nhận đặc tả mục 10 trên trial thật: đăng nhập
  hai phương thức, mời người thật, hai lớp gồm step-up Google, thu hồi
  thiết bị, nhắn tin/file hai chiều với agent, nhóm, thẻ quyết định
  người–agent và agent–agent, khóa tài khoản.
- Báo cáo kết quả thực tế cho Owner kiểm chứng trên dữ liệu thật trước khi
  coi M9 xong; production vẫn quyết riêng.

## 4. Rủi ro và cách chặn

- **Thư viện trẻ (Better Auth):** spike lát cắt 0 đã đạt có điều kiện;
  ranh giới OIDC + lớp trừu tượng danh tính (đặc tả mục 3A.2) giữ lõi
  quyền tách khỏi bảng thư viện để gắn Keycloak/IdP ngoài sau này không
  sửa lõi. Nâng phiên bản thư viện phải kiểm lại tiêu chí bảo mật spike.
- **Ngoại lệ mã phiên nguyên văn:** lớp giảm rủi ro bắt buộc (đặc tả
  mục 3A.4); cổng đánh giá lại trước production/bán bản dùng chung cho
  khách ngoài — chưa qua cổng không mở khách ngoài. Rủi ro còn lại:
  lộ bản sao DB/tài khoản DB thì mã phiên còn hạn bị dùng giả danh tới
  khi hết hạn/thu hồi.
- **Rò rỉ chéo doanh nghiệp:** khóa `tenant_id` ở máy chủ mọi truy vấn,
  test chéo doanh nghiệp từ lát cắt 1, lỗi không tiết lộ tồn tại; đây là
  trách nhiệm lõi Relay, không giao cho thư viện danh tính.
- **Khóa Owner ngoài hệ thống:** tài khoản riêng là đường chính thống không
  phụ thuộc Google; mã dự phòng hai lớp; cổng bảo mật đi trước kích hoạt,
  chỉ thu hồi đường cũ sau khi đăng nhập mới + khôi phục + phân quyền +
  audit đạt, trong cửa sổ quay lui giới hạn.
- **Lộ liên kết token qua log:** không ghi log URL mời/đặt lại; thư kiểm
  thử qua adapter giả/tài khoản mô phỏng; đặt lại mật khẩu trên trial dùng
  chung tắt tới khi kênh thư được duyệt; kiểm thử quét log.
- **Mất quyền khi cắt chuyển:** ánh xạ grant viewer do Owner xác minh từng
  grant, giữ hạn/thu hồi, chặn cắt chuyển nếu người đang hoạt động chưa
  ánh xạ; không sao chép dữ liệu trial cho spike/kiểm thử khi chưa phê
  duyệt riêng kèm làm sạch.
- **Thư mời vào thư rác:** gắn tên miền + SPF/DKIM/DMARC khi chính thức;
  giao diện Thành viên có gửi lại/thu hồi, không phụ thuộc một lần gửi.
- **Mở rộng quyền ngoài ý muốn:** kiểm tra vai/quyền ở máy chủ mọi endpoint,
  kiểm thử từ chối người không quyền như M8; admin không tự thành quyền đọc.
- **ACK của agent xóa mất timeline người:** tách TTL vận chuyển khỏi lưu
  trữ cuộc trò chuyện (đặc tả mục 5.2), cổng chính sách Owner trước lát
  cắt 5, kiểm thử hồi quy hỗn hợp/chỉ-người/asset bắt buộc. Cùng rủi ro
  cho thẻ quyết định agent–agent (hạn 30 ngày + thử lại so với ACK-purge
  24 giờ/7 ngày): cổng lưu trữ bắt buộc đầu lát cắt 7, hiện vật quyết
  định giữ tới hạn + cửa sổ thử lại hoặc hạn thẻ bị chặn trong chân trời
  lưu trữ bảo đảm, tombstone tối thiểu (`decision_id`/`thread_id` mờ/trạng thái cuối/
  mốc thời gian, không nội dung/principal/khóa idempotency) giữ vô thời hạn
  sau khi hiện vật bị xóa, kiểm thử đồng hồ giả bắt buộc.
- **Trùng tin khi gửi lại:** idempotency key bắt buộc, kiểm thử gửi trùng và
  mất mạng giữa chừng.
- **Phạm vi phình:** lớp tương tác (reaction/forward/mention/read receipt),
  realtime và SSO doanh nghiệp nằm ngoài M9, quyết riêng sau.

## 5. Cổng quyết định của Owner trong quá trình làm

1. Duyệt đặc tả + kế hoạch này và phạm vi M9 (sau rà soát Codex).
2. ~~Chốt thư viện xác thực~~ — đã chốt 2026-12-18 (Better Auth 1.7.30
   nhúng + đa doanh nghiệp + ranh giới OIDC + ngoại lệ mã phiên, mục 1).
   Cổng còn mở: đánh giá lại ngoại lệ mã phiên trước production/bán bản
   dùng chung cho khách ngoài.
3. Duyệt dịch vụ gửi thư/chi phí trước khi bật gửi thật.
4. Duyệt ADR-0023 trước khi bật admin cấp quyền/mời.
5. Chốt chính sách lưu trữ tin/asset dùng chung trước lát cắt 5.
6. Duyệt gộp và triển khai trial từng PR như quy trình hiện nay.
