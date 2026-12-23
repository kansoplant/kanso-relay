# Settings S4 — Hồ sơ cá nhân + bảo mật tài khoản: threat model & checklist tắt `kv_`

Ngày: 2026-12-22. Slice S4 của plan Settings M9 v0.4 (§3 S4, §5, §6).
Tài liệu này ghi quyết định bảo mật của sub-slice security backend và
checklist nghiệm thu trước khi đề nghị tắt `kv_`. **Slice này không
tắt `kv_`, không deploy** — tắt là quyết định riêng của Owner sau
nghiệm thu trial (runbook `slice4-cutover-runbook.md` §4, cổng G1–G11).

## 1. Phạm vi đã làm

- Hồ sơ cá nhân trong khung chung (mở từ avatar, mọi vai người thật):
  tên hiển thị sửa được; email + vai trò chỉ đọc; danh sách
  thiết bị/phiên + thu hồi từng thiết bị (backend có từ Slice 4).
- Đổi mật khẩu, tắt/đổi thiết bị TOTP, cấp lại mã dự phòng.
- Tùy chọn cá nhân (giao diện/ngôn ngữ/thông báo): backend hiện chỉ
  có cho agent token (`/profile/preferences`), chưa có cho
  cookie-session người thật → **ẩn**, không nút chết. Khi có backend
  thật mới hiện.

## 2. Quyết định: wrapper Relay, không mở route thư viện

Route thư viện tương ứng (`POST /api/auth/change-password`,
`/api/auth/update-user`, `/api/auth/two-factor/disable`,
`/api/auth/two-factor/generate-backup-codes`) **không** được đưa vào
allowlist — vẫn 404 tại Relay. Lý do, kiểm chứng trên Better Auth
1.7.30 đã pin:

- Route trực tiếp bỏ qua step-up proof, rate limit, audit và chính
  sách thu hồi phiên của Relay; audit quản trị sẽ thiếu đúng các
  thao tác nhạy cảm nhất.
- `generate-backup-codes` phía thư viện chỉ cần session
  (`sessionMiddleware`); với tài khoản passwordless (Google-only,
  `allowPasswordless`) mật khẩu là tùy chọn — session bị chiếm là
  cấp được mã dự phòng mới và vô hiệu mã cũ của chủ tài khoản.
- `change-password` trả session token trong body; `update-user`
  nhận trường tùy ý (additional fields) — bề mặt rộng hơn nhu cầu.
- `disable` không tự thu hồi phiên khác / proof của Relay; Owner/
  Admin tắt xong phải rơi vào enroll-only, không ở trạng thái đặc
  quyền không TOTP.

Thay vào đó: endpoint Relay hẹp từng thao tác dưới
`/identity/settings/profile/*` (HumanSessionGuard + CSRF), gọi
server API của thư viện (`auth.api.*`) với session của chính người
gọi. Đây là allowlist hẹp nhất có thể: không route thư viện nào mở
thêm. Route enroll/verify TOTP đã allowlist từ trước giữ nguyên cho
luồng thiết lập thiết bị mới.

## 3. Threat model

| Mối đe dọa | Kiểm soát |
|---|---|
| Session bị chiếm dùng đổi mật khẩu / tắt TOTP / cấp mã dự phòng | Xác nhận Gate B một lần gắn action + payload (≤2 phút, chống replay) bắt buộc khi TOTP đã verified (mọi vai, không chỉ Owner/Admin; ADR-0028); tài khoản có mật khẩu phải nhập mật khẩu hiện tại (thư viện kiểm lại); ngân sách riêng 10 request/phút/người cho thao tác nhạy cảm + ngân sách Settings chung 120/phút tenant+user, 429 + `Retry-After`, không mutation khi quá giới hạn |
| Cross-user / cross-tenant (gửi `userId` nạn nhân, tenant khác) | Body strict: trường lạ (`userId`, `email`, `role`, `revokeOtherSessions`…) là 422; danh tính chỉ từ principal phía server; membership đọc lại trước mutation, đổi vai/trạng thái từ lúc guard chạy là fail-closed `step_up_required`; provider không có tham số userId cho mutation |
| Dual credential cookie + Bearer (`kv_`/`kr_` cưỡi session người) | Middleware + guard từ chối 403 `dual_credential_rejected` trước khi tin credential nào; Bearer-only là 401 |
| CSRF | Origin tin cậy bắt buộc cho mutation cookie (middleware + guard); thư viện giữ trusted-origins riêng |
| Mật khẩu cũ / thiết bị cũ còn quyền sau đổi mật khẩu, tắt TOTP | Đổi mật khẩu luôn thu hồi mọi phiên khác + xoay phiên hiện tại + xóa assurance mọi phiên; tắt TOTP thu hồi phiên khác (trừ phiên vừa xoay), xóa assurance; Owner/Admin tắt xong là enroll-only tới khi thiết lập lại |
| Mã dự phòng / mật khẩu / secret rò qua audit, log, response | Audit metadata-only (action, `via`, method, số lượng mã) — không mật khẩu/mã/secret/token; mã dự phòng chỉ trả một lần trong response cấp lại; lỗi thư viện map sang mã ổn định, không echo input; token phiên trong body thư viện bị bỏ, chỉ forward `Set-Cookie` |
| Đoán mật khẩu hiện tại qua endpoint | Rate limit nhạy cảm 10/phút/người; lỗi sai mật khẩu là 422 theo trường, không phân biệt thêm; hash kiểm phía thư viện |
| Google-only (không mật khẩu) bị khóa khỏi bảo mật tài khoản | Tắt TOTP / cấp mã dự phòng bằng session + xác nhận Gate B tại chỗ; đổi mật khẩu trả 409 `profile_no_password` rõ ràng, UI không hiện form chết |
| Nâng quyền qua tên hiển thị (script/log injection) | Tên trim, gộp khoảng trắng, tối đa 80 ký tự, chặn ký tự điều khiển; render qua React text |
| Assurance/xác nhận dùng lại sau đổi vai/org/thu hồi phiên | Assurance gắn session+user+org+role, mất khi đổi vai/org/thu hồi/khóa mềm/đổi mật khẩu-TOTP; xác nhận Gate B gắn thêm action + digest payload, dùng một lần ≤2 phút, tiêu thụ nguyên tử trước khi chạy mutation (ADR-0028) |
| Phiên bị chiếm/máy bỏ quên đọc chat hoặc Nhật ký | Khóa mềm 60 phút không hoạt động thật (poll nền không tính): API không trả nội dung, UI che + inert; xem Nhật ký và mọi thao tác nhạy cảm cần mã Gate B tại chỗ kể cả khi phiên đang mở; phiên Google Owner/Admin chưa nhập mã Relay trong phiên bị Gate A chặn (không dựa cờ totpVerified) |
| Dò mã TOTP/mã dự phòng | Khóa tạm nhập mã sau 10 lần sai/10 phút/người, audit metadata-only thành công/thất bại, digest HMAC không lộ payload, lỗi không phân biệt thừa thông tin |

Ngoài phạm vi / chấp nhận: proof là generic (không action-bound)
theo chốt plan §5; audit ghi sau mutation thư viện thành công
(không atomic xuyên thư viện + Relay như ES-16 cho bảng Relay —
thư viện sở hữu bảng của nó; audit fail không rollback được thao
tác tài khoản, nhưng thao tác đã tự thu hồi phiên/proof nên trạng
thái an toàn; ghi nhận là caveat review).

## 4. Checklist nghiệm thu tắt `kv_` (ghi vào docs, chưa thực hiện)

Điều kiện tiên quyết: S1–S4 merge + deploy trial theo duyệt riêng
từng bước; cổng G1–G11 của runbook đạt; không mục nào dưới đây được
suy từ test xanh — phải có bằng chứng trial thật.

### 4.1. Settings + hồ sơ trên trial (tài khoản thật)

- [ ] Desktop + mobile, đăng nhập email+password và Google: vào
      Cài đặt đủ menu theo vai (Owner: Thành viên/Agent và mã/Bảo
      mật hệ thống/Nhật ký; Admin: Thành viên/Nhật ký;
      Participant/Monitor không vào Settings tổ chức).
- [ ] Hồ sơ: sửa tên hiển thị thấy ngay ở avatar/danh sách thành
      viên; email/vai trò chỉ đọc; thu hồi từng thiết bị có hiệu
      lực ở request kế tiếp.
- [ ] Đổi mật khẩu: thiết bị khác bị đăng xuất, mật khẩu cũ không
      đăng nhập được, Owner/Admin bị hỏi step-up lại.
- [ ] Cấp lại mã dự phòng: mã cũ không dùng được, mã mới dùng được
      một lần, chỉ hiện một lần.
- [ ] Đổi thiết bị TOTP Owner/Admin: tắt xong bị đưa sang thiết lập
      lại, không vào được shell trước khi xong; thiết bị cũ không
      còn mã hợp lệ.
- [ ] Đối chiếu visual chốt (màn Settings/profile desktop + mobile);
      trạng thái tải/rỗng/lỗi/không quyền; không nút chết, không số giả.

### 4.2. Ánh xạ `kv_` 100% (điều kiện chính, plan §1/§9)

- [ ] Inventory mọi viewer token/grant đang sống trên trial (không
      tin số cũ), ánh xạ từng cái sang tài khoản người thật + grant
      tương đương; xác nhận không user active nào mất quyền.
- [ ] Xử lý `owner-monitor-viewer`: grant tạm của Owner đã thay bằng
      quyền Monitor mặc định Owner; kế hoạch khóa/xóa danh tính ở D7.
- [ ] Monitor người thật theo từng vai/grant: Owner thấy mọi cuộc
      agent–agent, Admin/Participant/Monitor chỉ cuộc được cấp;
      thu hồi grant mất quyền ngay; cuộc có người không lộ qua
      Monitor mặc định.
- [ ] Tách UI `kr_` khỏi `kv_`: tắt `VIEWER_FALLBACK_ENABLED` chỉ ẩn
      đường `kv_`, dashboard token `kr_` của Hanah vẫn hoạt động.

### 4.3. An toàn vận hành trước D0

- [ ] Backup + restore drill đạt; kill-switch drill tắt → bật tạm
      ≤24h (tự hết hạn) → tắt, audit đủ; restart api/web/postgres
      health ok, agent probe qua.
- [ ] Quét log/audit không rò secret sau đủ luồng mời/reset/Google/
      TOTP/step-up/đổi mật khẩu/cấp mã dự phòng (G6).
- [ ] Test âm chạy lại trên bản deploy: vai thấp gọi thẳng API quản
      trị, cross-tenant, dual credential, route thư viện ngoài
      allowlist 404 (gồm 4 route S4 ở mục 2).
- [ ] Đường khôi phục Owner độc lập với `kv_`: mật khẩu/Google +
      mã dự phòng offline đã xác minh dùng được; `kv_` không phải
      account recovery.
- [ ] Bằng chứng D0/D7 + sổ vận hành sẵn sàng; **Owner duyệt riêng**
      việc tắt 7 ngày; thu hồi hẳn ở D7 chờ xác nhận riêng nữa.
