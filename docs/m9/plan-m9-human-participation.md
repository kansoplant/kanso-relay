# KANSO Relay M9 — Kế hoạch triển khai theo lát cắt

**Trạng thái:** kế hoạch để Codex rà soát, Owner duyệt phạm vi trước khi giao
đội code. Đặc tả đi kèm: `spec-m9-human-participation.md`.
**Cách làm giữ nguyên quy trình đang chạy:** đội Hanah code, Codex rà soát độc
lập và hỗ trợ triển khai trial trên máy Windows; mỗi PR qua CI, Owner duyệt
gộp và triển khai; kiểm chứng giao diện bằng trình duyệt thật, ảnh chụp mô
phỏng phải gắn nhãn dữ liệu mô phỏng.

## 1. Chọn thư viện xác thực (quyết định trước khi code)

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

**Đề xuất: Better Auth**, với điều kiện lát cắt 0 (spike) chứng minh được trên
bản sao trial: đăng nhập mật khẩu + Google cùng email thành một người, TOTP
bắt buộc theo vai, thu hồi phiên từng thiết bị, chặn đăng ký tự do chỉ mời,
và không vỡ kiểm tra quyền Monitor hiện nay. Spike không đạt thì quay lại
Owner với bằng chứng trước khi chọn Keycloak, không tự đổi hướng.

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

## 3. Lát cắt và thứ tự PR

Mỗi lát cắt một PR độc lập rà soát được; không gộp nhiều lát cắt vào một PR.
Ước lượng là thứ tự phụ thuộc, không phải cam kết thời gian.

### Lát cắt 0 — Spike thư viện xác thực (không lên trial)
- Dựng Better Auth trên bản sao dữ liệu trial: hai phương thức cùng email một
  người, TOTP, thu hồi phiên, chặn đăng ký tự do, hook kiểm tra lời mời.
- Kết quả: báo cáo đạt/không đạt từng tiêu chí mục 1 kèm bằng chứng; Owner
  chốt thư viện. Không đạt thì dừng, trình lựa chọn thay thế.

### Lát cắt 1 — Nền danh tính người (backend)
- Migration cộng thêm bảng người/phiên/liên kết OAuth theo đặc tả mục 5;
  đăng nhập/đăng xuất/phiên, Google OAuth, đặt lại mật khẩu qua adapter gửi
  thư (trial: ghi log liên kết nếu chưa có dịch vụ, không gửi thật).
- Chặn đăng ký tự do ở máy chủ; vai mặc định không cấp quyền gì.
- Kiểm thử: cùng email một người, Google lạ bị từ chối, phiên thu hồi,
  giới hạn tốc độ đăng nhập, lỗi không lộ tồn tại tài khoản.

### Lát cắt 2 — Mời thành viên và giao diện Thành viên
- API mời/gửi lại/thu hồi/nhận mời; quyền gán sẵn theo cuộc; audit.
- Giao diện Cài đặt > Thành viên + cửa sổ mời + trang nhận lời mời, token/
  component dùng chung, điện thoại hẹp không tràn.
- Gửi thư thật chỉ bật khi Owner duyệt dịch vụ gửi thư.

### Lát cắt 3 — Vai, quyền xem và di trú Owner
- Bốn vai, kiểm tra quyền ở máy chủ cho Monitor/Messages; Owner mặc định xem
  mọi cuộc agent–agent kèm audit; người khác theo grant.
- Tạo tài khoản Owner thật, chuyển quyền từ `owner-monitor-viewer`, thu hồi
  danh tính tạm và gỡ đăng nhập `kv_` sau khi Owner vào được đường mới.
- Admin cấp quyền/mời chỉ bật khi ADR-0023 được duyệt; trước đó Owner-only.

### Lát cắt 4 — Hai lớp, thiết bị, xác nhận lại
- TOTP bắt buộc Owner/admin, mã dự phòng, đặt lại có audit; Hồ sơ > Bảo mật:
  đổi mật khẩu, liên kết Google, danh sách thiết bị/thu hồi.
- Xác nhận lại cho thao tác nhạy cảm; khóa tài khoản chặn phiên/quyền ngay.

### Lát cắt 5 — Soạn và gửi tin trong Messages
- Ô soạn, đính kèm qua API asset M7 bằng phiên người, idempotency, trạng
  thái gửi/lỗi/thử lại, giữ nội dung khi phiên hết hạn.
- Chỉ thành viên cuộc gửi được; người chỉ xem không có ô soạn; Monitor vẫn
  chỉ đọc.

### Lát cắt 6 — Tạo cuộc trực tiếp và nhóm người–agent
- Tạo cuộc với một/nhiều agent và người, đặt tên nhóm, danh sách theo hoạt
  động mới nhất, avatar nhóm xếp chồng như đặc tả M8.
- Người ngoài cuộc không thấy/không gửi được; audit tạo cuộc và thêm thành
  viên.

### Lát cắt 7 — Kiểm chứng cuối và triển khai trial
- Chạy toàn bộ tiêu chí chấp nhận đặc tả mục 10 trên trial thật: đăng nhập
  hai phương thức, mời người thật, hai lớp, thu hồi thiết bị, nhắn tin/file
  hai chiều với agent, nhóm, khóa tài khoản.
- Báo cáo kết quả thực tế cho Owner kiểm chứng trên dữ liệu thật trước khi
  coi M9 xong; production vẫn quyết riêng.

## 4. Rủi ro và cách chặn

- **Thư viện trẻ (Better Auth):** spike lát cắt 0 là cổng chặn; ánh xạ bảng
  giữ lớp vai/quyền của Relay tách khỏi bảng thư viện để đổi thư viện không
  đổi mô hình quyền.
- **Khóa Owner ngoài hệ thống:** tài khoản riêng là đường chính thống không
  phụ thuộc Google; mã dự phòng hai lớp; chỉ gỡ đăng nhập cũ sau khi Owner
  vào được đường mới trên trial.
- **Thư mời vào thư rác:** gắn tên miền + SPF/DKIM/DMARC khi chính thức;
  giao diện Thành viên có gửi lại/thu hồi, không phụ thuộc một lần gửi.
- **Mở rộng quyền ngoài ý muốn:** kiểm tra vai/quyền ở máy chủ mọi endpoint,
  kiểm thử từ chối người không quyền như M8; admin không tự thành quyền đọc.
- **Trùng tin khi gửi lại:** idempotency key bắt buộc, kiểm thử gửi trùng và
  mất mạng giữa chừng.
- **Phạm vi phình:** lớp tương tác (reaction/forward/mention/read receipt),
  realtime và SSO doanh nghiệp nằm ngoài M9, quyết riêng sau.

## 5. Cổng quyết định của Owner trong quá trình làm

1. Duyệt đặc tả + kế hoạch này và phạm vi M9 (sau rà soát Codex).
2. Chốt thư viện xác thực sau spike lát cắt 0.
3. Duyệt dịch vụ gửi thư/chi phí trước khi bật gửi thật.
4. Duyệt ADR-0023 trước khi bật admin cấp quyền/mời.
5. Duyệt gộp và triển khai trial từng PR như quy trình hiện nay.
