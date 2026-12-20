# KANSO Relay M9 — Lát cắt 4: đặc tả kích hoạt đăng nhập thật

> **Trạng thái:** Owner (anh Trần) đã chốt ngày **2026-12-20** (xem mục 2).
> **Mục đích của tài liệu này:** ghi rõ quyết định, lý do và quy trình để
> đội Codex (review) nắm cùng một chuẩn, và để sau này tra cứu ngược lịch
> sử vì sao hệ thống được làm như vậy. Đây là tài liệu chuẩn cho lát cắt 4;
> nếu code hoặc tài liệu khác mâu thuẫn với mục 2, tài liệu này thắng cho
> tới khi Owner chốt lại và ghi quyết định mới vào đây.
>
> Liên quan: `spec-m9-human-participation.md` (đặc tả M9),
> `plan-m9-human-participation.md` (kế hoạch lát cắt, mục 2 và mục lát
> cắt 4), ADR-0024 (danh tính người), ADR-0023 (ủy quyền Admin — còn
> DRAFT, chưa bật).

## 1. Bối cảnh

Lát cắt 1–3 đã gộp vào `main` (lát cắt 3 gộp 2026-12-20, main
`4472785`): nền danh tính đa doanh nghiệp, mời thành viên + giao diện
Thành viên, quản lý vai/quyền xem. Toàn bộ vẫn sau cờ
`IDENTITY_ENABLED` mặc định tắt; thư mời đi vào hộp thư giả lập (sink);
đăng nhập thật (cookie phiên người) chưa nối vào Messages/Monitor;
Owner vẫn xem bằng mã xem tạm `kv_` (`owner-monitor-viewer`).

Lát cắt 4 kích hoạt đăng nhập thật trên trial: phiên cookie người dùng
được Messages/Monitor, thư mời và đặt lại mật khẩu gửi thật, Google
thật, Owner chuyển sang tài khoản thật, mã xem tạm chỉ còn là dự phòng
có thời hạn rồi thu hồi hẳn.

Kế hoạch lát cắt 4 đã qua review độc lập của Codex Coordinator ngày
2026-12-20: kết luận **REWORK** với 5 điểm bắt buộc bổ sung (mục 3).
Owner chốt hai quyết định còn mở cùng ngày (mục 2). Sau khi hai quyết
định này được ghi vào đặc tả, đội Hanah viết code, Codex review PR,
Owner duyệt gộp và duyệt triển khai trial là hai quyết định riêng.

## 2. Quyết định Owner đã chốt (2026-12-20)

### 2.1. Nhà cung cấp gửi thư: Resend gói miễn phí cho trial

- Dùng **Resend** (dịch vụ gửi thư giao dịch) gói miễn phí cho giai
  đoạn trial: 3.000 thư/tháng, tối đa 100 thư/ngày (vượt là dừng gửi,
  không tự tính tiền). Lượng thư của Relay chỉ gồm thư mời và đặt lại
  mật khẩu nên hạn mức này đủ; chạm hạn mức là tín hiệu nâng gói hoặc
  đổi nhà cung cấp, không phải lỗi kiến trúc.
- **Resend gửi thư thật ngay từ đầu**, không phải thư giả: mục đích là
  kiểm chứng toàn bộ đường thư mời/đặt lại mật khẩu chạy thật tới hộp
  thư người nhận trong giai đoạn thử nghiệm.
- **Không xây dịch vụ gửi email, không cần hộp thư nhận.** SMTP chỉ là
  cấu hình kết nối (máy chủ, cổng, tên đăng nhập, khóa/mật khẩu ứng
  dụng, địa chỉ gửi) khai vào cấu hình hệ thống — cùng cơ chế plugin
  SMTP của WordPress: hệ thống cần gửi thư thì dùng thông số đã khai
  để nhờ nhà cung cấp gửi. Địa chỉ gửi dạng `no-reply@...` là đủ.
- **Thay thế được bằng cấu hình, không sửa code:** Relay chỉ nói chuyện
  qua SMTP chuẩn và một adapter gửi thư duy nhất; thông số nằm trong
  cấu hình từng bản triển khai. Đổi nhà cung cấp, đổi sang hộp thư
  doanh nghiệp thật, hay bán cho SME (mỗi khách dùng tên miền/tài
  khoản gửi thư của họ, hoặc của KANSO nếu KANSO host) đều chỉ đổi
  cấu hình. Không khóa kiến trúc vào Resend.
- **Tên miền gửi trial:** tên miền phụ riêng của `cucmamxoi.com` cho
  thư hệ thống (ví dụ `mail.cucmamxoi.com`, gửi từ
  `no-reply@mail.cucmamxoi.com`), tách uy tín thư hệ thống khỏi thư
  công việc thường ngày. Chuyển sang tên miền KANSO chính thức là đổi
  cấu hình + bản ghi xác thực, quyết định riêng khi có tên miền chính
  thức trong hồ sơ.
- **Xác thực tên miền bắt buộc:** SPF/DKIM/DMARC đầy đủ trước khi coi
  đường thư là đạt, để thư không vào hộp thư rác.
- **Ranh giới phê duyệt:** tạo tài khoản nhà cung cấp và thêm bản ghi
  DNS là bước cần Owner duyệt riêng khi tới lúc thực hiện; code và
  cấu hình mẫu (`.env.example`, placeholder) không tự tạo tài khoản,
  không đổi DNS, không phát sinh chi phí. Khóa SMTP là secret: chỉ ở
  biến môi trường/kho secret, không vào repo, log hay dòng lệnh.

Lý do không chọn phương án khác (khảo sát giá 2026-12-20): Brevo miễn
phí 300 thư/ngày nhưng phải chờ duyệt tài khoản và thiên về marketing;
Amazon SES rẻ nhất khi lượng rất lớn nhưng tài khoản mới bị khóa chế
độ thử, phải xin duyệt mới gửi thật; Postmark uy tín cao nhưng trả phí
từ 15 USD/tháng ngay cho lượng thư rất nhỏ. SMTP sẵn có của tên miền
giới hạn gửi và độ tin cậy vào hộp thư kém hơn dịch vụ chuyên thư giao
dịch.

### 2.2. Dự phòng mã xem tạm `kv_`: 7 ngày, tắt nhưng khôi phục được

- Sau khi Owner chuyển sang tài khoản thật, mã xem tạm
  `owner-monitor-viewer`/`kv_` được giữ **7 ngày** ở trạng thái **tắt
  nhưng khôi phục được** (disabled-but-recoverable): không dùng song
  song hai đường xác thực vô thời hạn, nhưng có đường quay lui nếu
  đăng nhập/khôi phục tài khoản thật gặp sự cố trong cửa sổ này.
- Hết 7 ngày và Owner xác nhận đăng nhập + khôi phục ổn thì **thu hồi
  hẳn** mã xem tạm và các grant tạm; bước thu hồi cuối cần xác nhận
  của Owner, không tự động lặng lẽ.
- Trong cửa sổ dự phòng phải ghi rõ (runbook mục 4.3): ai được bật lại
  dự phòng, tín hiệu nào kích hoạt quay lui, phiên nào bị thu hồi khi
  quay lui, và grant tạm nào còn hiệu lực. Không hồi sinh grant đã
  chết/hết hạn.

### 2.3. Trình tự làm việc (không đổi)

Kế hoạch → Codex review → Owner chốt phạm vi → đội Hanah viết code →
Codex review PR → Owner duyệt gộp → Owner duyệt triển khai trial
(riêng). Đội Hanah viết code; Codex review độc lập và hỗ trợ
local/deploy trên máy trial. Gộp không đồng nghĩa triển khai.

## 3. Năm điểm Codex yêu cầu bổ sung (review 2026-12-20)

Kế hoạch ban đầu bị REWORK vì năm điểm sau chưa đủ chặt để thực thi an
toàn. Cả năm điểm là yêu cầu bắt buộc của lát cắt 4, không phải gợi ý:

1. **[P0] Hợp đồng định tuyến phiên cookie người cho Messages/Monitor.**
   Controller lõi hiện chỉ nhận Bearer (`kr_`/`kv_`); client cookie chỉ
   đi `/identity/*`. Phải chốt: route/guard/principal cho người, trang
   đáp theo capability máy chủ trả (participant/admin/Owner →
   Messages, monitor → Monitor), CSRF cho mọi mutation bằng cookie,
   ngữ nghĩa 401/403, gắn tenant, Owner mặc định chỉ xem cuộc
   agent–agent kèm audit mỗi lần mở nội dung. Cookie + Bearer đi cùng
   lúc: từ chối hoặc ưu tiên fail-closed, **không bao giờ cộng quyền**
   hai đường. Ma trận test: cookie/Bearer/cả hai × vai × thu hồi
   grant/khóa tài khoản/hết phiên/cross-tenant.
2. **[P0] Hàng đợi thư cho đặt lại mật khẩu.** Hiện chỉ thư mời dùng
   `identity_mail_outbox`; đặt lại mật khẩu của Better Auth đi thẳng
   vào sink. Phải mở rộng outbox cho reset (loại thư, URL hành động mã
   hóa, idempotency, hết hạn, thử lại có giới hạn, xóa mật mã khi
   hủy/hết hạn), chọn adapter thật (mục 2.1), vòng đời worker +
   health/dead-letter, chứng minh khởi động lại không mất/không trùng
   thư. Không bật `IDENTITY_MAIL_ENABLED` chỉ bằng cấu hình hiện tại.
3. **[P0] Runbook tạo Owner + cắt chuyển + quay lui `kv_`.** Đăng ký
   tự do đang tắt nên cần đường tạo/nhận tài khoản Owner một lần phía
   máy chủ (không nhận vai từ client), membership + audit nguyên tử,
   rồi mật khẩu/TOTP/mã dự phòng, liên kết Google cùng email, khôi
   phục thật. Kiểm kê từng mã xem tạm/grant, Owner xác minh ánh xạ,
   giữ hạn/thu hồi, không hồi sinh grant chết. Ghi rõ dự phòng theo
   mục 2.2.
4. **[P1] Vòng đời secret.** `IDENTITY_OUTBOX_KEY` hiện là một khóa
   64-hex không mã khóa/rotation; xoay khóa khi còn hàng chờ làm dữ
   liệu mã hóa không giải được. Phải chốt: sinh/lưu/sao lưu/khôi
   phục/quyền đọc, xoay khóa (xả/hủy hàng chờ trước, hoặc keyring +
   mã khóa), kiểm tra sau khôi phục/khởi động lại, quay lui. Áp dụng
   tương tự cho `IDENTITY_SECRET` và Google client secret. Không
   secret trên dòng lệnh/log.
5. **[P1] Thứ tự trial và cổng bằng chứng.** Trước cắt chuyển: sao lưu
   + triển khai migration/code/cấu hình khi `kv_` còn nguyên; Google
   thật trên origin công khai qua proxy (Secure/SameSite/state-PKCE,
   email lạ bị từ chối); thư thật SPF/DKIM/DMARC + giao thư + đặt lại
   mật khẩu; mật khẩu và Google đều phải qua TOTP của Relay; khôi
   phục bằng mã dự phòng/đặt lại mật khẩu; test âm phân quyền/audit/
   quét log; diễn tập khởi động lại/quay lui. Mỗi cổng ghi rõ người
   chịu trách nhiệm, lệnh/bằng chứng, kết quả kỳ vọng, điều kiện
   dừng/quay lui. Chỉ khi đăng nhập + khôi phục + phân quyền + audit
   đều đạt mới chuyển giao diện mặc định và thu hồi `kv_` theo mục 2.2.

## 4. Runbook cắt chuyển (khung bắt buộc)

Chi tiết lệnh/bằng chứng từng cổng nằm trong PR lát cắt 4 và được Codex
review cùng code; khung dưới đây là chuẩn không được bỏ bước.

### 4.1. Trước cắt chuyển

- Sao lưu cơ sở dữ liệu trial và xác minh khôi phục được; `kv_` còn
  nguyên trong suốt bước này.
- Triển khai migration/code/cấu hình với `IDENTITY_ENABLED` vẫn tắt;
  đặt `IDENTITY_OUTBOX_KEY` (bắt buộc khi bật danh tính) và secret
  theo mục 3.4, không in giá trị ra log/báo cáo.
- Cấu hình SMTP Resend + SPF/DKIM/DMARC trên tên miền phụ trial
  (mục 2.1) sau khi Owner duyệt tạo tài khoản/thêm DNS.

### 4.2. Tạo Owner và kiểm chứng

- Tạo/nhận tài khoản Owner một lần phía máy chủ, membership + audit
  nguyên tử; đặt mật khẩu, đăng ký TOTP, lưu mã dự phòng; liên kết
  Google cùng email (email khác bị từ chối).
- Kiểm chứng đủ cổng mục 3.5: đăng nhập hai phương thức (cả hai qua
  TOTP Relay), khôi phục, phân quyền (kể cả test âm cross-tenant,
  grant bị thu hồi, tài khoản bị khóa), audit không chứa nội
  dung/token/email thô trong log.
- Ánh xạ grant viewer tạm sang tài khoản Owner thật từng grant do
  Owner xác minh; chặn cắt chuyển nếu người đang hoạt động chưa ánh
  xạ sẽ mất quyền.

### 4.3. Cắt chuyển và dự phòng 7 ngày

- Bật `IDENTITY_ENABLED`, giao diện mặc định chuyển sang đăng nhập
  tài khoản thật; `kv_` chuyển trạng thái tắt-nhưng-khôi-phục-được,
  bắt đầu đếm cửa sổ 7 ngày (mục 2.2).
- Quay lui trong cửa sổ: chỉ Owner (hoặc người Owner chỉ định trong
  runbook PR) được bật lại dự phòng; tín hiệu quay lui là đăng nhập/
  khôi phục tài khoản thật thất bại có bằng chứng; khi quay lui, thu
  hồi phiên người đang lỗi và ghi audit, không mở song song vô hạn.
- Hết cửa sổ + Owner xác nhận ổn: thu hồi hẳn `owner-monitor-viewer`/
  `kv_` và grant tạm, ghi audit, cập nhật tài liệu trạng thái.

## 5. Ngoài phạm vi lát cắt 4

- Soạn/gửi tin trong Messages (lát cắt 5) và tạo nhóm người–agent
  (lát cắt 6), thẻ quyết định (lát cắt 7): không dựng control giả
  trong lát cắt 4.
- Bật quyền Admin cấp grant/mời vượt Owner-only: chờ ADR-0023 được
  duyệt.
- Tạo tài khoản Resend, đổi DNS, phát sinh chi phí: chờ Owner duyệt
  riêng tại thời điểm thực hiện (mục 2.1).
- Production: quyết định riêng của Owner, không suy ra từ trial.

## 6. Lịch sử quyết định

| Ngày | Quyết định | Nguồn |
|---|---|---|
| 2026-12-18 | Hai phương thức đăng nhập ngang hàng (tài khoản Relay email+mật khẩu là đường chính thống, Google là một trong hai), mời theo email 7 ngày dùng một lần, 4 vai, TOTP bắt buộc Owner/Admin | Owner chốt toàn bộ quyết định danh tính M9 |
| 2026-12-18 | Thư viện nhúng + đa doanh nghiệp + ranh giới OIDC; ngoại lệ lưu băm mã phiên chấp nhận cho nội bộ/trial, đánh giá lại trước production/bán SaaS | Owner chốt sau so sánh SME |
| 2026-12-19 | Quyền mời: Owner mời mọi vai (kèm step-up khi mời Admin), Admin chỉ mời Participant/Monitor, không đường nào tạo Owner; hàng đợi thư giao dịch; giao diện Thành viên thu hẹp; grant gán sẵn kích hoạt khi chấp nhận | Owner chốt 4 điểm lát cắt 2 |
| 2026-12-19 | Vai chỉ theo dõi bắt buộc chọn ≥1 cuộc trò chuyện khi mời; nút hình người chỉ ở Monitor trong lát cắt 3, Messages để lát cắt 6 | Owner chốt theo đề xuất |
| 2026-12-20 | Lát cắt 3 gộp (main `4472785`), chưa triển khai trial | Owner duyệt gộp |
| 2026-12-20 | Kế hoạch lát cắt 4: Codex REWORK, 5 điểm bắt buộc (mục 3) | Codex Coordinator review qua Relay |
| 2026-12-20 | **Resend miễn phí cho trial, tên miền phụ `cucmamxoi.com`, SMTP thay thế được bằng cấu hình; dự phòng `kv_` 7 ngày tắt-nhưng-khôi-phục-được** | **Owner chốt (mục 2)** |
| 2026-12-20 | Owner yêu cầu ghi rõ spec để đội Codex nắm và tra cứu lịch sử — tài liệu này | Owner chỉ đạo |
