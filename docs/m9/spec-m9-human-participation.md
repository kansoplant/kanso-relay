# KANSO Relay M9 — Đặc tả: con người tham gia (Human participation)

**Trạng thái:** đặc tả để Codex rà soát và Owner duyệt phạm vi. Chưa triển khai.
**Nguồn quyết định:** Owner chốt toàn bộ quyết định danh tính M9 ngày 2026-12-18
(bản quyết định v0.2 + bổ sung cơ chế mời/giao diện). Mọi điểm dưới đây bám
theo quyết định đó; điểm nào chưa chốt được ghi rõ ở mục 11.
**Nguồn chuẩn giao diện:** `docs/design/UI-CHOT-M8.md`, `global-tokens.css`,
`color-tokens.css`, `screen-spec-m8.md`. KANSO Soft Neutral, iOS/macOS +
Scandinavian Minimalism, một hệ line icon, không emoji, không giá trị thô
ngoài token, component dùng chung cho Messages/Monitor.

## 1. Mục tiêu và phạm vi

M9 đưa con người vào Relay như người dùng thật: đăng nhập bình thường, nhắn tin
trực tiếp với agent trong giao diện, tạo nhóm người–agent, và quản lý thành
viên/quyền xem trên giao diện. Thay thế hoàn toàn cách dùng token xem tạm
(`kv_`) của M8/M8.5/M8.6.

Trong phạm vi:

- Danh tính người: tài khoản riêng (email + mật khẩu, đường chính thống) và
  Google OAuth là hai phương thức ngang nhau; cùng email = một danh tính.
- Chỉ người được mời mới có tài khoản; không đăng ký tự do.
- Bốn vai: Owner, admin được ủy quyền, người tham gia, người chỉ xem.
- Phiên đăng nhập ghi nhớ thiết bị, thu hồi từng thiết bị, xác nhận lại cho
  thao tác nhạy cảm.
- Xác thực hai lớp bắt buộc Owner/admin.
- Mời thành viên đích danh qua email, giao diện Cài đặt > Thành viên.
- Soạn/gửi tin nhắn và đính kèm file trong Messages; tạo nhóm người–agent.
- Chuyển quyền xem của danh tính tạm `owner-monitor-viewer` sang tài khoản
  Owner thật rồi thu hồi danh tính tạm.

Ngoài phạm vi M9: đăng nhập bằng số điện thoại/OTP, Apple/Microsoft OAuth,
SSO doanh nghiệp (SAML/SCIM), nhiều workspace/tổ chức, thanh toán, ứng dụng
di động gốc, WebSocket realtime (vẫn theo ADR-0008, quyết riêng), lớp tương
tác sau M9 (reaction/forward/mention/read receipt — hướng đã ghi roadmap,
chưa duyệt triển khai), production go-live (quyết riêng).

## 2. Nguyên tắc bất biến

1. **Không tự chế xác thực.** Mật khẩu, phiên, hai lớp, đặt lại mật khẩu và
   OAuth dùng thư viện mã nguồn mở đã kiểm chứng, chạy trên hạ tầng của
   mình. Relay không tự viết cơ chế băm mật khẩu, token phiên hay TOTP.
2. **Một người một danh tính.** Tài khoản riêng và Google cùng email liên kết
   thành một người, một vai, một bộ quyền.
3. **Agent và người tách hẳn.** Agent giữ token riêng như hiện nay, quản lý
   trong Cài đặt/Quản trị. Token agent không dùng đăng nhập trình duyệt;
   phiên người không thay token agent khi agent gửi tin.
4. **Quyền quản trị không tự thành quyền đọc nội dung.** Chỉ Owner mặc định
   xem mọi cuộc trò chuyện agent–agent (có audit). Admin/người khác chỉ xem
   đúng cuộc được cấp quyền, thu hồi được ngay.
5. **Cùng mô hình tin nhắn.** Tin người gửi dùng canonical message (M6) và
   asset (M7) như agent: cùng allowlist/thành viên cuộc trò chuyện, audit,
   giới hạn tốc độ, mã hóa, lưu trữ, idempotency. Không đường tắt riêng.
6. **Không mạo danh.** Người không gửi được dưới tên agent; mọi tin người gửi
   ghi rõ người gửi là người, kèm audit.
7. **Khóa một chỗ mất hết.** Khóa tài khoản người thì mọi phiên và quyền của
   người đó mất theo, không đụng token agent không liên quan.

## 3. Vai trò và quyền

| Vai | Đăng nhập | Nhắn tin | Xem Monitor | Mời/quản lý thành viên | Cấp quyền xem | Token agent |
|---|---|---|---|---|---|---|
| Owner | Có | Có | Mọi cuộc, audit mỗi lần mở | Có | Có | Có |
| Admin được ủy quyền | Có | Có | Chỉ cuộc được cấp | Mời người tham gia/chỉ xem; không tạo admin/Owner | Trong phạm vi được ủy quyền (ADR-0023) | Không, trừ khi Owner ủy quyền riêng |
| Người tham gia | Có | Cuộc mình là thành viên | Chỉ cuộc được cấp | Không | Không | Không |
| Người chỉ xem | Có | Không | Chỉ cuộc được cấp | Không | Không | Không |

- Phòng ban là cách gom nhóm người/agent, không phải vai trò quyền.
- Admin không tự nâng mình, không khóa/xóa Owner, không xem nội dung ngoài
  quyền được cấp dù có quyền quản trị hệ thống.
- Mọi thay đổi vai/quyền ghi audit: ai làm, cho ai, trước/sau, lúc nào.
- ADR-0023 (ủy quyền admin cho Monitor grant) phải được Owner duyệt trước khi
  bật phần admin cấp quyền; trước đó phần này Owner-only như hiện nay.

## 4. Màn hình và luồng

### 4.1 Đăng nhập

Thẻ trắng căn giữa trên nền canvas KANSO như đặc tả M8 mục Login, thay ô token
bằng:

1. Logo K, tiêu đề “KANSO Relay”, mô tả ngắn.
2. Ô email, ô mật khẩu (hiện/ẩn bằng line icon), nút chính “Đăng nhập”.
3. Dòng phân cách “hoặc”, nút “Đăng nhập bằng Google”.
4. Liên kết “Quên mật khẩu?”; ghi chú chỉ người được mời mới có tài khoản.
5. Lỗi hiện ngay dưới form bằng chữ, không chỉ đổi màu; không lộ email nào
   tồn tại hay không.
6. Sau đăng nhập vào Messages; người chỉ xem vào Monitor.

Luồng phụ: quên mật khẩu → nhập email → thông báo chung “nếu email có tài
khoản, liên kết đặt lại đã được gửi” → liên kết trong email (hạn ngắn, dùng
một lần) → đặt mật khẩu mới → mọi phiên cũ bị thu hồi, đăng nhập lại.
Tài khoản chỉ có Google thì khôi phục qua Google; vẫn đặt được mật khẩu riêng
sau khi đăng nhập để có đường chính thống.

### 4.2 Xác thực hai lớp

- Owner/admin: lần đăng nhập đầu bằng tài khoản riêng bắt buộc thiết lập
  TOTP (quét mã bằng ứng dụng xác thực, xác nhận một mã, nhận mã dự phòng
  dùng một lần hiển thị một lần duy nhất). Chưa thiết lập xong không vào
  được phần quản trị.
- Đăng nhập Google dựa vào hai lớp của Google; Relay không hỏi TOTP riêng
  cho phiên Google ở M9.
- Người tham gia/chỉ xem: hai lớp tùy chọn trong Hồ sơ > Bảo mật.
- Mất thiết bị hai lớp: Owner đặt lại cho người khác sau xác nhận lại; chính
  Owner dùng mã dự phòng. Mọi lần đặt lại ghi audit.

### 4.3 Cài đặt > Thành viên

Theo hướng Owner đã duyệt:

- Danh sách đang hoạt động: avatar, tên, email, vai trò, phương thức đăng
  nhập đã liên kết (tài khoản riêng/Google), trạng thái hai lớp, lần hoạt
  động gần nhất. Bấm vào một người mở chi tiết: đổi vai, cấp/thu hồi quyền
  xem từng cuộc, thu hồi phiên, khóa/mở tài khoản.
- Thẻ “Đang chờ mời”: email, vai dự kiến, người mời, ngày hết hạn; nút Gửi
  lại và Thu hồi.
- Nút “Mời thành viên” mở cửa sổ: email, vai trò, chọn cuộc trò chuyện được
  xem (có thể để trống, cấp sau), nút Gửi lời mời. Không mời bằng liên kết
  chia sẻ tự do.
- Trên điện thoại: danh sách một cột, cửa sổ mời thành sheet toàn màn hình;
  mục Thành viên vẫn tới được từ Cài đặt như các mục khác.

### 4.4 Nhận lời mời

Liên kết trong email (hạn 7 ngày, dùng một lần) mở trang nhận lời mời:
hiện email được mời và vai dự kiến; hai lựa chọn — đặt mật khẩu tài khoản
riêng, hoặc đăng nhập Google đúng email được mời. Google email khác bị từ
chối với thông báo rõ. Nhận xong vào thẳng đúng vai và quyền đã gán.
Liên kết hết hạn/đã dùng/đã thu hồi: thông báo rõ, hướng liên hệ người mời;
không tạo tài khoản.

### 4.5 Hồ sơ > Bảo mật

- Đổi mật khẩu (xác nhận mật khẩu hiện tại), liên kết/hủy liên kết Google
  (không hủy được phương thức cuối cùng còn lại).
- Bật/tắt hai lớp theo vai; xem lại mã dự phòng chỉ bằng cách tạo bộ mới.
- Danh sách thiết bị đang đăng nhập: tên thiết bị/trình duyệt, lần dùng gần
  nhất, nút thu hồi từng thiết bị và thu hồi tất cả trừ thiết bị hiện tại.

### 4.6 Messages — soạn và gửi

- Ô soạn tin cuối cột timeline: nhập chữ nhiều dòng, nút đính kèm, nút gửi;
  Enter gửi, Shift+Enter xuống dòng. Trả lời trích dẫn dùng `reply_to` của
  M6 nếu đã có dữ liệu; hiển thị trích dẫn thuộc lớp tương tác sau M9 nếu
  chưa sẵn sàng, không chặn gửi tin thường.
- Đính kèm: chọn file/ảnh/video/audio/PDF như giới hạn M7 (50 MiB/file,
  10 asset/tin), hiện thẻ đính kèm dùng chung trước khi gửi, gỡ được từng
  file, thanh tiến trình tải lên, lỗi từng file không mất nội dung đã soạn.
- Gửi dùng idempotency key sinh phía client: bấm gửi hai lần, mất mạng rồi
  thử lại không tạo tin trùng. Tin đang gửi hiện trạng thái gửi/đã gửi/lỗi
  kèm nút thử lại; không giả lập “đã đọc”.
- Chỉ gửi được vào cuộc mình là thành viên; người chỉ xem không thấy ô soạn.
- Tạo cuộc mới: nút tạo trong Messages, chọn một agent (trực tiếp) hoặc nhiều
  agent/người (nhóm), đặt tên nhóm; thành viên thấy cuộc trong danh sách
  theo hoạt động mới nhất như hiện nay.
- Monitor giữ nguyên chỉ đọc: không ô soạn, không nút gửi, kể cả với Owner.

### 4.7 Trạng thái chung

Skeleton khi tải, trạng thái trống có hướng dẫn, lỗi có nút thử lại, không
quyền nói rõ liên hệ Owner/Admin. Phiên hết hạn giữa chừng: giữ nội dung đang
soạn, yêu cầu đăng nhập lại rồi tiếp tục, không mất tin chưa gửi.

## 5. Mô hình dữ liệu

Bảng mới (tên cuối cùng theo thư viện xác thực được chọn, ánh xạ 1-1):

- `human_users`: id, email chuẩn hóa duy nhất, tên hiển thị, vai, trạng thái
  (active/locked), thời điểm tạo/khóa, người mời.
- `human_credentials`: user_id, mật khẩu dạng băm do thư viện quản lý, trạng
  thái hai lớp TOTP, mã dự phòng dạng băm.
- `human_oauth_accounts`: user_id, nhà cung cấp (`google`), mã định danh
  phía Google, email phía Google; duy nhất theo (nhà cung cấp, mã định danh).
- `human_sessions`: id, user_id, băm token phiên, thiết bị/trình duyệt, IP
  rút gọn, tạo/lần dùng gần nhất/hết hạn, thời điểm thu hồi.
- `human_invites`: id, email, vai dự kiến, băm token mời, người mời, hết hạn,
  trạng thái (pending/accepted/revoked/expired), thời điểm nhận.
- `human_invite_grants`: invite_id, thread_id — quyền xem gán sẵn khi nhận.
- `human_thread_grants`: user_id, thread_id, người cấp, thời điểm cấp/thu
  hồi/hết hạn. Thay thế dần grant của viewer token M8.
- `human_thread_members`: thread_id, user_id, vai trong cuộc (member),
  thời điểm tham gia/rời. Người tham gia cuộc trò chuyện qua bảng này; agent
  giữ cơ chế thành viên hiện nay.
- `audit_events` mở rộng loại sự kiện: đăng nhập, đăng nhập thất bại, mời,
  nhận mời, đổi vai, cấp/thu hồi quyền, khóa tài khoản, thu hồi phiên, đặt
  lại hai lớp, Owner mở nội dung Monitor, người gửi tin.

Quy tắc: email chuẩn hóa chữ thường, duy nhất; token mời/đặt lại/phiên chỉ lưu
băm; không lưu mật khẩu gốc, không lưu token Google dài hạn nếu không cần;
xóa người là khóa + ẩn danh hiển thị, giữ audit và tin đã gửi.

## 6. API (hợp đồng bề mặt)

Nhóm xác thực (thư viện cung cấp phần lõi, Relay bọc kiểm tra mời/vai):

- `POST /auth/login`, `POST /auth/logout`, `GET /auth/session`
- `GET /auth/google/start`, `GET /auth/google/callback`
- `POST /auth/password/forgot`, `POST /auth/password/reset`
- `POST /auth/2fa/setup`, `POST /auth/2fa/verify`, `POST /auth/2fa/disable`
- `GET /auth/sessions`, `DELETE /auth/sessions/:id`
- `POST /auth/step-up` — xác nhận lại cho thao tác nhạy cảm, hiệu lực ngắn.

Nhóm thành viên/quyền (Owner/admin theo mục 3, audit mọi ghi):

- `GET /members`, `GET /members/:id`, `PATCH /members/:id` (vai, khóa/mở)
- `POST /members/invites`, `POST /members/invites/:id/resend`,
  `DELETE /members/invites/:id`, `GET /members/invites/pending`
- `POST /invites/accept` (mật khẩu) và luồng Google qua callback kèm token mời
- `PUT/DELETE /members/:id/grants/:threadId`

Nhóm nhắn tin người (phiên người, kiểm tra thành viên cuộc):

- `POST /threads` (trực tiếp/nhóm, thành viên agent + người)
- `POST /threads/:id/messages` — canonical message như agent, idempotency key
  bắt buộc, người gửi lấy từ phiên, không nhận từ thân yêu cầu.
- Tải asset dùng lại API M7 với phiên người thay token agent, cùng kiểm tra
  thành viên/quyền và giới hạn.

Mọi endpoint ghi: kiểm tra vai + quyền ở máy chủ, giới hạn tốc độ riêng cho
đăng nhập/mời/đặt lại mật khẩu, chống CSRF cho phiên cookie, thông báo lỗi
không lộ thông tin tài khoản.

## 7. Bảo mật

- Phiên qua cookie `HttpOnly`, `Secure`, `SameSite=Lax` (Strict nếu không vỡ
  luồng Google callback), token phiên ngẫu nhiên dài, chỉ lưu băm, xoay vòng
  khi đăng nhập/đổi mật khẩu/nâng quyền.
- Phiên nhớ thiết bị: hết hạn sau khoảng 30 ngày không dùng, tự gia hạn khi
  còn dùng trong giới hạn trần tuyệt đối do thư viện hỗ trợ; thu hồi từng
  thiết bị có hiệu lực ngay ở yêu cầu kế tiếp.
- Thao tác nhạy cảm (mời admin, đổi vai, cấp/thu hồi quyền, tạo/thu hồi token
  agent, khóa tài khoản, đặt lại hai lớp) yêu cầu xác nhận lại trong thời
  gian ngắn gần nhất.
- Chống dò mật khẩu: giới hạn tốc độ theo IP + email, khóa tạm tăng dần,
  thông báo lỗi chung; không CAPTCHA tự chế ở M9.
- Google OAuth: kiểm tra `state`/PKCE theo thư viện, chỉ nhận email đã xác
  minh phía Google, email phải khớp lời mời/tài khoản đã liên kết; không tự
  tạo tài khoản từ Google lạ.
- Nội dung Monitor: Owner mở cuộc ghi audit; người khác cần grant còn hiệu
  lực; thu hồi grant/khóa tài khoản chặn ngay cả khi đang mở trang.
- Bí mật (khóa ký phiên, Google client secret, khóa dịch vụ gửi thư) nằm
  trong cấu hình máy chủ như hiện nay, không vào repo, không in ra log.

## 8. Email

Cần gửi: lời mời, đặt lại mật khẩu, cảnh báo đăng nhập thiết bị mới (tùy
chọn M9). Trial dùng dịch vụ gửi thư sẵn có; chính thức gắn tên miền KANSO
(SPF/DKIM/DMARC) để thư mang thương hiệu và tránh thư rác. Chọn dịch vụ và
chi phí là quyết định riêng của Owner trước khi triển khai phần gửi thật;
đặc tả này chỉ chốt hợp đồng: một adapter gửi thư duy nhất, mẫu thư tiếng
Việt, liên kết một lần có hạn, không chứa nội dung cuộc trò chuyện.

## 9. Di trú từ M8.6

1. Tạo tài khoản Owner thật (email Owner, mật khẩu + hai lớp, liên kết
   Google cùng email).
2. Chuyển 5 quyền xem của `owner-monitor-viewer` thành quyền mặc định của
   Owner (mục 3) — kiểm chứng Owner thấy đúng các cuộc đó và mọi cuộc
   agent–agent khác theo quyền mặc định, audit ghi nhận.
3. Thu hồi token viewer tạm, khóa/xóa danh tính `owner-monitor-viewer`,
   gỡ đường đăng nhập bằng `kv_` khỏi giao diện. Token admin `kr_` giữ cho
   quản trị hệ thống theo cơ chế hiện nay, không còn là đường đăng nhập
   người dùng thường.
4. Grant viewer cũ của người khác (nếu có) chuyển thành `human_thread_grants`
   khi người đó nhận lời mời cùng email; grant không khớp ai thì hết hạn tự
   nhiên, không tự gán.
5. Di trú dữ liệu là migration cộng thêm (expand-only) như M6/M7; tắt đường
   đăng nhập cũ chỉ sau khi Owner đăng nhập đường mới thành công trên trial.

## 10. Tiêu chí chấp nhận

- Người chưa được mời không tạo được tài khoản bằng cả hai phương thức;
  Google email khác email mời bị từ chối.
- Cùng một người đăng nhập tài khoản riêng và Google vào cùng tài khoản, vai
  và quyền; không sinh tài khoản thứ hai.
- Owner xem mọi cuộc agent–agent, mỗi lần mở nội dung có audit; admin/người
  tham gia/chỉ xem chỉ thấy cuộc được cấp, thu hồi là mất quyền ngay.
- Owner/admin chưa bật hai lớp không vào được quản trị; mã dự phòng dùng một
  lần; đặt lại hai lớp có audit.
- Phiên nhớ thiết bị khoảng 30 ngày không dùng; thu hồi một thiết bị không
  ảnh hưởng thiết bị khác và không đụng token agent.
- Mời → nhận → vào đúng vai/quyền; lời mời hết hạn/đã dùng/đã thu hồi không
  dùng lại được; gửi lại/thu hồi hoạt động trên giao diện Thành viên.
- Người gửi tin chữ và file cho agent, agent trả lời, hai phía thấy đúng thứ
  tự; gửi trùng/thử lại không nhân đôi tin; người không phải thành viên
  không gửi/xem được; người chỉ xem không có ô soạn.
- Tạo nhóm người–agent, thành viên thấy và nhắn được; người ngoài nhóm không
  thấy cuộc.
- Khóa tài khoản chặn đăng nhập, phiên và quyền ngay; mở lại khôi phục vai
  và quyền chưa bị thu hồi riêng.
- Giao diện đúng token/component dùng chung, kiểm chứng trình duyệt thật
  desktop + điện thoại hẹp, gồm đăng nhập, mời, thành viên, soạn tin.
- Không còn đường đăng nhập `kv_`; `owner-monitor-viewer` đã thu hồi.

## 11. Điểm còn mở (không chặn viết đặc tả, chặn triển khai liên quan)

1. Chọn thư viện xác thực cụ thể — đánh giá và đề xuất trong kế hoạch M9,
   Owner duyệt trước khi code.
2. Chọn dịch vụ gửi thư và tên miền gửi — Owner duyệt riêng (chi phí).
3. ADR-0023 ủy quyền admin — duyệt trước khi bật admin cấp quyền/mời admin.
4. Trần tuyệt đối của phiên và thời hạn xác nhận lại — chốt số khi chọn thư
   viện, trong khung mục 7.
5. Hiển thị trích dẫn trả lời trong timeline — thuộc lớp tương tác sau M9
   nếu chưa sẵn sàng; gửi kèm `reply_to` vẫn ghi dữ liệu.
