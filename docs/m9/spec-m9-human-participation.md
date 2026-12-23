# KANSO Relay M9 — Đặc tả: con người tham gia (Human participation)

**Trạng thái:** đặc tả để Codex rà soát và Owner duyệt phạm vi. Chưa triển khai.
**Nguồn quyết định:** Owner chốt toàn bộ quyết định danh tính M9 ngày 2026-12-18
(bản quyết định v0.2 + bổ sung cơ chế mời/giao diện), và chốt bổ sung chuẩn
thẻ quyết định (decision card) vào phạm vi M9 cùng ngày 2026-12-18. Cùng ngày,
Owner chốt hướng danh tính sản phẩm SME: thư viện nhúng Better Auth 1.7.30
(ghim phiên bản đã spike, lát cắt 0 đạt có điều kiện), thiết kế đa doanh
nghiệp (organization/tenant) và ranh giới OIDC ngay từ lõi M9, chấp nhận
ngoại lệ mã phiên lưu nguyên văn kèm lớp giảm rủi ro cho nội bộ/trial và
đánh giá lại trước production/bán cho khách ngoài (mục 3A). Mọi điểm
dưới đây bám theo các quyết định đó; điểm nào chưa chốt được ghi rõ ở mục 11.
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
- Chuẩn thẻ quyết định (decision card) của Relay: agent hoặc người gửi yêu
  cầu quyết định có cấu trúc, người/agent được ủy quyền bấm chọn một phương
  án, kết quả là tin nhắn chuẩn nằm trong lịch sử (mục 4.8).
- Chuyển quyền xem của danh tính tạm `owner-monitor-viewer` sang tài khoản
  Owner thật rồi thu hồi danh tính tạm.
- **Đa doanh nghiệp từ lõi:** mô hình tổ chức/doanh nghiệp (tenant), thành
  viên và vai theo doanh nghiệp nằm trong mô hình dữ liệu ngay từ lát cắt 1,
  dù bản đầu chỉ có một doanh nghiệp là KANSO (mục 3A.1).
- **Ranh giới OIDC:** Relay nói chuyện với lớp danh tính qua một lớp trừu
  tượng mỏng theo chuẩn OIDC (người dùng, doanh nghiệp, vai, quyền xem), để
  sau này gắn hệ danh tính ngoài (Keycloak/IdP doanh nghiệp) không sửa lõi
  (mục 3A.2).

Ngoài phạm vi M9: đăng nhập bằng số điện thoại/OTP, Apple/Microsoft OAuth,
triển khai SSO doanh nghiệp (SAML/SCIM) và giao diện quản trị nhiều doanh
nghiệp cho khách ngoài (chỉ chừa ranh giới OIDC và mô hình dữ liệu đa doanh
nghiệp theo mục 3A), thanh toán, ứng dụng
di động gốc, WebSocket realtime (vẫn theo ADR-0008, quyết riêng), lớp tương
tác sau M9 (reaction/forward/mention/read receipt — hướng đã ghi roadmap,
chưa duyệt triển khai), production go-live (quyết riêng).

## 2. Nguyên tắc bất biến

1. **Không tự chế xác thực.** Mật khẩu, phiên, hai lớp, đặt lại mật khẩu và
   OAuth dùng thư viện mã nguồn mở đã kiểm chứng, chạy trên hạ tầng của
   mình. Relay không tự viết cơ chế băm mật khẩu, token phiên hay TOTP.
2. **Một người một danh tính toàn cục.** Tài khoản riêng và Google cùng email
   liên kết thành một danh tính người; thành viên, vai và quyền xem là theo
   từng doanh nghiệp (mục 3A.1), không phải một vai/bộ quyền toàn cục.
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
8. **Tách dữ liệu theo doanh nghiệp là trách nhiệm của lõi Relay.** Mọi
   truy vấn dữ liệu người/cuộc trò chuyện/tin nhắn/asset/quyền phải khóa
   theo doanh nghiệp (tenant) ở máy chủ; không hệ danh tính nào làm thay.
   Kiểm tra chéo doanh nghiệp có test riêng (mục 3A.1, mục 10).
9. **Ranh giới chuẩn mở.** Lõi Relay chỉ phụ thuộc lớp trừu tượng danh tính
   theo OIDC, không phụ thuộc trực tiếp vào bảng/API riêng của thư viện
   nhúng ngoài lớp bọc (mục 3A.2).

## 3. Vai trò và quyền

| Vai | Đăng nhập | Nhắn tin | Xem Monitor | Mời/quản lý thành viên | Cấp quyền xem | Token agent |
|---|---|---|---|---|---|---|
| Owner | Có | Có | Mọi cuộc agent–agent, audit mỗi lần mở; cuộc có người chỉ khi là thành viên hoặc được cấp quyền | Có | Có | Có |
| Admin được ủy quyền | Có | Có | Chỉ cuộc được cấp | Mời người tham gia/chỉ xem; không tạo admin/Owner | Trong phạm vi được ủy quyền (ADR-0023) | Không, trừ khi Owner ủy quyền riêng |
| Người tham gia | Có | Cuộc mình là thành viên | Chỉ cuộc được cấp | Không | Không | Không |
| Người chỉ xem | Có | Không | Chỉ cuộc được cấp | Không | Không | Không |

- **Phạm vi Monitor chỉ gồm cuộc agent–agent.** Quyền mặc định của Owner
  áp dụng đúng phạm vi đó, không mở rộng sang cuộc có người tham gia:
  cuộc hỗn hợp người–agent và cuộc người–người chỉ xem được khi là thành
  viên cuộc (hiện trong Messages) hoặc được cấp quyền rõ ràng từng cuộc,
  kể cả với Owner. Không suy diễn quyền xem cuộc có người từ vai Owner.
- Admin inspect giữ nguyên metadata-only như hiện nay: quyền quản trị hệ
  thống không thành quyền đọc nội dung, và M9 không nới điểm này.
- Phòng ban là cách gom nhóm người/agent, không phải vai trò quyền.
- Admin không tự nâng mình, không khóa/xóa Owner, không xem nội dung ngoài
  quyền được cấp dù có quyền quản trị hệ thống.
- Mọi thay đổi vai/quyền ghi audit: ai làm, cho ai, trước/sau, lúc nào.
- ADR-0023 (ủy quyền admin cho Monitor grant) phải được Owner duyệt trước khi
  bật phần admin cấp quyền; trước đó phần này Owner-only như hiện nay.

## 3A. Danh tính sản phẩm SME: đa doanh nghiệp, ranh giới OIDC, triển khai

Owner chốt 2026-12-18: Relay có thể bán cho SME khác, triển khai trên máy
chủ của họ, hoặc build đội agent cho họ trên máy chủ mình. Ba hình thức
dùng chung một lõi; phần danh tính thiết kế cho sản phẩm ngay từ M9, không
làm bản nội bộ rồi đập đi khi có khách đầu tiên.

### 3A.1 Mô hình đa doanh nghiệp (tenant/organization)

- **Một lõi, nhiều doanh nghiệp.** Doanh nghiệp (tenant/organization) là
  đơn vị tách dữ liệu cao nhất: thành viên, vai, lời mời, quyền xem,
  agent, cuộc trò chuyện, tin nhắn, asset và audit đều thuộc đúng một
  doanh nghiệp. Bản đầu (nội bộ/trial) chỉ có một doanh nghiệp mặc định
  là KANSO; không có giao diện tạo/quản trị nhiều doanh nghiệp trong M9,
  nhưng mô hình dữ liệu và kiểm tra quyền đã đa doanh nghiệp từ lát cắt 1.
- **Khóa theo doanh nghiệp ở máy chủ.** Mọi hàng dữ liệu liên quan mang
  `tenant_id` (hoặc suy ra duy nhất qua khóa ngoại tới hàng đã có
  `tenant_id`); mọi truy vấn/endpoint lọc theo doanh nghiệp của phiên/
  token đang gọi, không nhận `tenant_id` từ client làm căn cứ quyền.
  Phiên người gắn doanh nghiệp đang hoạt động (active organization);
  token agent thuộc đúng một doanh nghiệp. Người thuộc nhiều doanh
  nghiệp (khi bật sau M9) chỉ thấy dữ liệu của doanh nghiệp đang hoạt
  động; đổi doanh nghiệp là thao tác rõ ràng, ghi audit.
- **Vai theo doanh nghiệp.** Bốn vai mục 3 là vai trong một doanh nghiệp;
  Owner của doanh nghiệp này không có quyền gì ở doanh nghiệp khác.
  Quyền mặc định xem Monitor của Owner chỉ áp dụng trong doanh nghiệp
  của mình, vẫn chỉ cuộc agent–agent và vẫn audit. Không có vai
  "siêu quản trị" đọc nội dung xuyên doanh nghiệp; vận hành hệ thống
  (nếu có) vẫn metadata-only như admin inspect.
- **Lời mời theo doanh nghiệp.** Lời mời đích danh thuộc một doanh
  nghiệp, vai dự kiến và quyền xem gán sẵn chỉ trong doanh nghiệp đó;
  nhận lời mời không cấp quyền ở doanh nghiệp khác. Cùng một email có
  thể là thành viên nhiều doanh nghiệp với vai khác nhau, vẫn một danh
  tính người (mục 2.2).
- **Kiểm chứng tách biệt:** test chéo doanh nghiệp bắt buộc từ lát cắt 1
  (mục 10): người/agent của doanh nghiệp A không đọc, gửi, mời, cấp
  quyền, resolve thẻ quyết định hay thấy metadata nội dung của doanh
  nghiệp B qua bất kỳ đường nào (REST/MCP/import/asset/audit/activity),
  kể cả khi biết id của hàng dữ liệu phía B — trả lỗi không tiết lộ tồn
  tại, cùng nguyên tắc chống rò rỉ của mục 4.8.

### 3A.2 Ranh giới OIDC và liên kết IdP ngoài

- **Lớp trừu tượng danh tính.** Lõi Relay (quyền, thành viên, Monitor,
  nhắn tin) chỉ dùng một hợp đồng mỏng: định danh người ổn định, email
  đã xác minh, doanh nghiệp + vai, trạng thái khóa, bằng chứng step-up.
  Better Auth 1.7.30 nhúng là nhà cung cấp danh tính mặc định phía sau
  lớp này; bảng/API riêng của thư viện không rò ra ngoài lớp bọc.
- **Relay tiêu thụ OIDC.** Đăng nhập Google hiện nay là một trường hợp
  của mẫu chung: nhà cung cấp ngoài xác thực, Relay ánh xạ (nhà cung
  cấp, định danh ngoài, email đã xác minh) vào danh tính + doanh nghiệp
  theo lời mời, không tự tạo tài khoản/doanh nghiệp từ đăng nhập lạ.
  Đường liên kết IdP doanh nghiệp (Google Workspace/Microsoft/Keycloak
  của khách) sau M9 đi đúng mẫu này: cấu hình IdP theo doanh nghiệp,
  ánh xạ nhóm/vai có kiểm chứng, không sửa lõi quyền.
- **Keycloak gắn sau cho khách lớn.** Khi khách yêu cầu SSO/LDAP/SCIM
  hoặc chuẩn phiên doanh nghiệp ngay từ đầu, gắn Keycloak (hoặc IdP của
  khách) qua ranh giới OIDC này thay/vào cùng thư viện nhúng; đây là
  phương án đã cân nhắc và để dành, không phải việc của M9. Zitadel
  không chọn vì nghĩa vụ giấy phép AGPL-3.0 khi bán sản phẩm đóng.
- **Không khóa chặt:** xuất/nhập danh tính người, doanh nghiệp, vai và
  quyền xem phải khả thi bằng dữ liệu của Relay (không phụ thuộc định
  dạng riêng của thư viện), để đổi nhà cung cấp danh tính không mất
  lịch sử quyền/audit.

### 3A.3 Ba hình thức triển khai

1. **Dùng chung trên máy chủ mình (SaaS):** nhiều doanh nghiệp một hệ,
   tách dữ liệu theo mục 3A.1; đây là hình thức chịu thẩm định bảo mật
   cao nhất và là mốc đánh giá lại ngoại lệ mã phiên (mục 3A.4).
2. **Bản riêng cho một khách** trên máy chủ mình: một doanh nghiệp,
   cùng lõi, tách hạ tầng/dữ liệu theo khách.
3. **Cài trên máy chủ khách (on-prem):** một gói triển khai, thư viện
   nhúng không thêm hệ danh tính riêng phải vận hành/sao lưu/nâng cấp
   trên máy khách; khách tự giữ dữ liệu và tài khoản. Cấu hình bí mật
   (khóa ký phiên, Google client secret, khóa gửi thư) theo từng bản
   cài, không dùng chung giữa các khách.

Cả ba hình thức dùng cùng migration, cùng hợp đồng API và cùng test
tách doanh nghiệp; khác nhau ở cấu hình triển khai, không rẽ nhánh code
danh tính.

### 3A.4 Ngoại lệ mã phiên nguyên văn (Owner chấp nhận 2026-12-18)

Spike lát cắt 0 (Better Auth 1.7.30, Codex duyệt conditional-go) chứng
minh thư viện lưu mã phiên nguyên văn trong cơ sở dữ liệu, không chỉ lưu
băm như chuẩn chặt nhất và như đặc tả này từng yêu cầu. Owner chấp nhận
ngoại lệ này cho nội bộ/trial, với các điều kiện bắt buộc:

- **Phạm vi ngoại lệ:** chỉ mã phiên người trong bảng phiên của thư
  viện. Mật khẩu, mã dự phòng hai lớp, token mời/đặt lại vẫn chỉ lưu
  dạng băm; token agent giữ cơ chế hiện nay. Không mở rộng ngoại lệ
  sang bí mật khác.
- **Lớp giảm rủi ro bắt buộc:** cơ sở dữ liệu chỉ máy chủ Relay truy cập
  (không mở ra mạng ngoài, quyền DB tối thiểu cho ứng dụng); mã hóa ổ
  đĩa/sao lưu; trần hết hạn tuyệt đối của phiên (mục 7) kèm ba lớp bọc
  Relay đã chứng minh ở spike (trần tuyệt đối mọi route, step-up gắn
  phiên, cổng hai lớp cho phiên Google đặc quyền gồm chế độ chỉ-đăng-ký
  cho người chỉ có Google); thu hồi phiên/khóa tài khoản hiệu lực ngay
  yêu cầu kế tiếp; thao tác nhạy cảm bắt step-up mới; không ghi mã
  phiên vào log/audit/báo cáo lỗi (quét rò rỉ như spike đã làm).
- **Rủi ro còn lại ghi rõ:** ai lấy được bản sao cơ sở dữ liệu hoặc chiếm
  được máy chủ/tài khoản DB có thể dùng mã phiên còn hạn để giả danh
  người đang đăng nhập tới khi phiên hết hạn hoặc bị thu hồi. Mã hóa ổ
  đĩa không chặn được bản dump logic từ tài khoản DB hợp lệ.
- **Cổng đánh giá lại:** trước production, trước khi bán bản dùng chung
  cho khách ngoài, hoặc khi khách thẩm định yêu cầu chuẩn phiên doanh
  nghiệp — Owner quyết lại trên bằng chứng: thư viện đã hỗ trợ lưu băm,
  lớp băm bọc riêng có thiết kế rà soát riêng, hoặc gắn Keycloak/IdP
  ngoài qua ranh giới OIDC (mục 3A.2). Chưa qua cổng này không mở
  đăng ký/khách ngoài trên bản dùng chung.
- Không tự xây lớp băm token hay lớp phiên thứ hai trong M9; muốn làm
  phải có thiết kế riêng được rà soát như một quyết định mới.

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

- Owner/admin: lần đăng nhập đầu bắt buộc thiết lập TOTP của Relay (quét mã
  bằng ứng dụng xác thực, xác nhận một mã, nhận mã dự phòng dùng một lần
  hiển thị một lần duy nhất), bất kể đăng nhập bằng tài khoản riêng hay
  Google. Chưa thiết lập xong không vào được phần quản trị.
- **Đăng nhập Google không phải bằng chứng đã qua hai lớp.** Relay không
  kiểm chứng được tài khoản Google có bật hai lớp hay phiên Google đó có
  thật sự qua bước hai lớp hay không, nên phiên Google của Owner/admin vẫn
  phải qua bước xác nhận TOTP của Relay (step-up) như phiên mật khẩu.
  Chỉ được bỏ bước này nếu spike lát cắt 0 chứng minh được một cổng bảo
  đảm phía nhà cung cấp mà Relay kiểm chứng được (provider assurance gate:
  claim xác thực mạnh đọc được và kiểm tra được ở máy chủ, không suy diễn
  từ việc đăng nhập thành công). Mặc định chốt trong đặc tả này là Relay
  step-up cho mọi phiên đặc quyền; đánh đổi trải nghiệm (Owner/admin đăng
  nhập Google vẫn phải nhập mã TOTP của Relay) được ghi ở mục 11 để Owner
  xác nhận, không tự ý nới lỏng khi code.
- Người tham gia/chỉ xem: hai lớp tùy chọn trong Hồ sơ > Bảo mật.
- Mất thiết bị hai lớp: Owner đặt lại cho người khác sau xác nhận lại; chính
  Owner dùng mã dự phòng. Mọi lần đặt lại ghi audit.
- **Gate A — assurance theo phiên (ADR-0028, Owner chốt 2026-12-23):**
  Owner/admin nhập mã Relay một lần cho mỗi phiên; bằng chứng gắn đúng
  phiên + người + tổ chức + vai phía máy chủ (`mfaVerifiedAt`/`mfaMethod`),
  không suy từ cờ `totpVerified` của tài khoản — phiên Google chưa nhập
  mã trong phiên đó vẫn bị chặn. Xem chat/Monitor không cần proof tươi
  5 phút như trước. Assurance mất khi đăng xuất, thu hồi phiên, đổi mật
  khẩu/TOTP, khóa tài khoản, đổi vai, chuyển tổ chức hoặc khóa mềm kích
  hoạt.
- **Khóa mềm 60 phút:** phiên đã có assurance (và vai đặc quyền) không có
  hoạt động thật trong 60 phút thì khóa: API trả
  `session_locked_inactivity`, không trả nội dung chat/Nhật ký; UI che
  nội dung, hộp mã tại chỗ giữ nguyên màn hình/ngữ cảnh, nhập đúng mở
  khóa đúng chỗ cũ. Chỉ hoạt động thật (nhập liệu, bấm, cuộn — heartbeat
  có CSRF + giới hạn tốc độ) mới tính; poll nền/tab mở để đó không tính.
  Nhiều tab cùng phiên chia sẻ trạng thái khóa/mở khóa. Người tham
  gia/chỉ xem chưa bật hai lớp không bị khóa mềm (không có mã Relay để mở;
  chính sách hiện tại không ép bật), đã bật và đã xác thực trong phiên thì
  khóa như vai đặc quyền.
- **Gate B — thao tác nhạy cảm:** xác nhận một lần gắn đúng action +
  payload, tối đa 2 phút, chống replay, hộp mã tại chỗ giữ ngữ cảnh;
  hủy không thực thi, sai mã không mất dữ liệu đang nhập. Xem Nhật ký
  kiểm toán là thao tác nhạy cảm. Danh sách đầy đủ theo endpoint matrix
  (`docs/api/endpoint-matrix.md`, nguồn sự thật
  `apps/api/src/identity/endpoint-matrix.ts`).

### 4.3 Cài đặt > Thành viên

Theo hướng Owner đã duyệt:

- Danh sách đang hoạt động: avatar, tên, email, vai trò, phương thức đăng
  nhập đã liên kết (tài khoản riêng/Google), trạng thái hai lớp, lần hoạt
  động gần nhất. Bấm vào một người mở chi tiết: đổi vai, cấp/thu hồi quyền
  xem từng cuộc, thu hồi phiên, khóa/mở tài khoản.
- Thẻ “Đang chờ mời”: email, vai dự kiến, người mời, ngày hết hạn; nút Gửi
  lại và Thu hồi.
- Nút “Mời thành viên” mở cửa sổ: email, vai trò, chọn cuộc trò chuyện được
  xem, nút Gửi lời mời. Không mời bằng liên kết chia sẻ tự do.
  **Owner chốt 2026-12-19 (Slice 3):** mời vai Monitor bắt buộc chọn ít
  nhất một cuộc (bất biến phía máy chủ `monitor_grant_required`, hạn grant
  phải dài hơn cửa sổ mời 7 ngày); participant có thể để trống, cấp sau.
  Admin không mời được Monitor vì grant gán sẵn Owner-only tới khi
  ADR-0023 được duyệt. Thu hồi grant cuối cùng của một Monitor phải xác
  nhận cảnh báo rõ (`acknowledgeLastGrant`); đổi vai sang Monitor cũng
  cần grant còn hiệu lực. Header Monitor có nút hình người “Thêm người
  quan sát” (chỉ khi máy chủ cấp capability); Messages không có nút thêm
  thành viên/tạo nhóm cho tới Slice 6 — không dựng nút giả.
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
  nhất, trạng thái khóa mềm/assurance của phiên, nút thu hồi từng thiết bị
  và thu hồi tất cả trừ thiết bị hiện tại. Thu hồi là thao tác nhạy cảm
  Gate B (hộp mã tại chỗ), có hiệu lực ngay ở yêu cầu kế tiếp.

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
- Monitor giữ nguyên chỉ đọc: không ô soạn, không nút gửi tự do, kể cả với
  Owner. Ngoại lệ hẹp duy nhất là nút chọn trên thẻ quyết định (mục 4.8) khi
  người xem chính là người được ủy quyền quyết định của thẻ đó.

### 4.7 Trạng thái chung

Skeleton khi tải, trạng thái trống có hướng dẫn, lỗi có nút thử lại, không
quyền nói rõ liên hệ Owner/Admin. Phiên hết hạn giữa chừng: giữ nội dung đang
soạn, yêu cầu đăng nhập lại rồi tiếp tục, không mất tin chưa gửi.

### 4.8 Thẻ quyết định (decision card) — chuẩn tương tác của Relay

Thẻ quyết định là chuẩn giao tiếp riêng của agent trong Relay: bên yêu cầu
gửi một tin nhắn canonical (M6) chứa phần dữ liệu chuẩn kiểu
`decision_request`; giao diện Relay vẽ thành thẻ có nút chọn; bên được ủy
quyền bấm một nút và **dịch vụ giải quyết nguyên tử phía máy chủ** ghi tin
chuẩn `decision_response`. Chuẩn dùng chung người–agent và agent–agent, có
phiên bản rõ ràng, là bằng chứng quyết định trong lịch sử. Đây là chuẩn
của Relay; nối hệ ngoài (M10) thì dịch sang chuẩn của họ.

**Yêu cầu quyết định (`decision_request`):**

- Mỗi tin nhắn chứa **tối đa một** `decision_request`. Thẻ có `decision_id`
  ổn định duy nhất (UUID do máy chủ cấp hoặc kiểm chứng duy nhất toàn hệ)
  gắn cố định với tin yêu cầu và cuộc trò chuyện; mọi tham chiếu dùng
  `decision_id`, không suy ra từ vị trí phần dữ liệu.
- `schema_version` bắt đầu `1`; máy chủ từ chối phiên bản không hỗ trợ.
- `question` văn bản thuần ≤ 2.000 ký tự; tóm tắt bối cảnh tùy chọn ≤ 4.000.
- `options`: 2–8 phương án, `id` ổn định duy nhất trong thẻ (≤ 64 ký tự),
  `label` ≤ 120 ký tự, mô tả tùy chọn ≤ 500 ký tự. **Phương án bất biến**
  sau khi thẻ được gửi: không sửa/thêm/xóa; muốn đổi thì hủy và gửi thẻ mới.
- `deciders`: 1–16 principal (người hoặc agent) được quyền quyết định.
  Chỉ định người quyết định **không cấp quyền đọc nội dung hay gửi tin**:
  người quyết định vẫn phải có quyền truy cập cuộc hợp lệ riêng (thành
  viên, hoặc grant xem còn hiệu lực) tại thời điểm chọn; quyền bị thu hồi
  thì bị từ chối chọn dù vẫn nằm trong `deciders`.
- `expires_at` **bắt buộc**, trong tương lai và không quá 30 ngày kể từ lúc
  gửi. Hết hạn theo **đồng hồ cơ sở dữ liệu** tại thời điểm giao dịch giải
  quyết: chọn tại đúng `expires_at` coi như đã hết hạn (biên đóng phía hết
  hạn), không dùng đồng hồ client. Hạn 30 ngày này chỉ hợp lệ khi lưu trữ
  bảo đảm giữ được thẻ tới hạn đó cộng cửa sổ thử lại (mục "Lưu trữ thẻ"
  dưới đây và mục 5.2); nếu chính sách lưu trữ Owner chốt ngắn hơn, máy
  chủ từ chối `expires_at` vượt chân trời lưu trữ bảo đảm bằng
  `decision_validation_failed` — không nhận thẻ rồi để dữ liệu bị xóa
  trước hạn quyết định.
- `correlation_id`/tham chiếu công việc gắn thẻ với công việc/PR gốc.
- Văn bản dự phòng là **phần văn bản canonical thông thường** đi kèm trong
  cùng tin nhắn (hoặc projection legacy của nó), tóm tắt câu hỏi + phương
  án đánh số; không có trường fallback riêng ngoài chuẩn canonical.

**Trả lời quyết định — chỉ dịch vụ giải quyết tạo được:**

- `decision_response` chính thức **chỉ** do dịch vụ giải quyết nguyên tử
  phía máy chủ tạo, qua endpoint resolve. Mọi đường nhập khác — gửi tin
  REST/MCP thông thường, nhập/import dữ liệu, adapter ngoài — mà thân tin
  chứa phần `decision_response` (hoặc tự xưng đã quyết định) đều bị từ
  chối với mã lỗi ổn định `decision_response_forbidden`. Client không bao
  giờ tự soạn được tin trả lời chính thức.
- Endpoint resolve kiểm chứng trong **một giao dịch cơ sở dữ liệu**, theo
  thứ tự: thẻ thuộc đúng cuộc trong đường dẫn (ràng buộc `thread_id`,
  lệch cuộc là `decision_not_found`) và người gọi còn quyền truy cập
  cuộc hiện tại hợp lệ (không có là `decision_forbidden`) — hai kiểm tra
  này chạy **trước** mọi lỗi trạng thái cuối, kể cả với tombstone sau
  khi hiện vật đã bị xóa — rồi mới tới `option_id` thuộc tập phương án
  bất biến của thẻ, người chọn thuộc `deciders`, thẻ đang chờ và chưa
  hết hạn theo đồng hồ DB. Sau đó nguyên tử ghi:
  chuyển trạng thái thẻ, tin `decision_response` (mã hóa như mọi tin
  canonical), phân phối (fanout) cho người/agent nhận, và bản ghi audit
  metadata. Bất kỳ bước nào lỗi thì toàn bộ giao dịch hủy, không có trạng
  thái nửa vời, không tin trả lời mồ côi.
- Mỗi thẻ giải quyết đúng một lần: hai lần chọn đồng thời chỉ một giao
  dịch thắng; bên thua nhận lỗi xung đột ổn định.
- **Ngữ nghĩa thử lại (idempotency):** khóa idempotency bắt buộc, phạm vi
  theo principal + thẻ. Bảo đảm trả lại **kết quả gốc** chỉ áp dụng trong
  **cửa sổ thử lại đã cấu hình** (độ dài do chính sách lưu trữ Owner chốt,
  mục lưu trữ thẻ dưới đây), tính từ thời điểm thẻ chốt/hủy hoặc
  `expires_at`, mốc nào muộn hơn. Trong cửa sổ đó: cùng principal + cùng
  khóa + cùng nội dung chọn trả lại kết quả gốc (kể cả khi thử lại sau khi
  thẻ đã hết hạn hay đã chốt), không tạo quyết định thứ hai; cùng khóa
  nhưng nội dung chọn khác: lỗi xung đột `decision_idempotency_conflict`;
  khóa mới sau khi thẻ đã chốt/hết hạn: lỗi xung đột/hết hạn tương ứng,
  không ghi đè.
- **Sau cửa sổ thử lại:** bảo đảm trả kết quả gốc hết hiệu lực (bản ghi
  idempotency/kết quả gốc có thể đã bị xóa theo chính sách lưu trữ), nhưng
  cấm quyết định thứ hai vẫn giữ nguyên vô thời hạn. Cơ chế bảo đảm là
  **tombstone tối thiểu** của thẻ ở trạng thái cuối, giữ vô thời hạn:
  chỉ `decision_id`, `thread_id` mờ (opaque, chỉ để ràng buộc đường dẫn
  và kiểm tra quyền truy cập cuộc), trạng thái cuối
  (`resolved`/`expired`/`cancelled`) và các mốc thời gian (tạo,
  `expires_at`, chốt/hủy/hết hạn) — không nội dung, không câu
  hỏi/nhãn/phương án, không principal, không khóa idempotency.
  Tombstone không bao giờ bị xóa theo chính sách lưu trữ nội dung, nên
  lỗi trạng thái cuối dưới đây đúng ở mọi thời điểm cho người gọi đúng
  cuộc còn quyền truy cập, kể cả sau khi tin yêu cầu/trả lời và bản ghi
  idempotency đã bị xóa; không tồn tại thời điểm resolve như vậy trả
  `decision_not_found` cho một thẻ từng tồn tại đã tới trạng thái cuối.
  Thứ tự kiểm tra khi resolve không đổi theo tuổi của thẻ, kể cả khi
  chỉ còn tombstone: **trước hết** ràng buộc đường dẫn — `thread_id`
  trong đường dẫn phải trùng `thread_id` đã lưu của thẻ/tombstone, lệch
  cuộc trả `decision_not_found` — **và** người gọi phải còn quyền truy
  cập cuộc hiện tại hợp lệ (thành viên hoặc grant xem còn hiệu lực; chỉ
  định `deciders` cũ không còn trong tombstone nên không thay thế được
  quyền truy cập cuộc), không có quyền trả `decision_forbidden`. Chỉ
  sau khi hai kiểm tra đó đạt mới được tiết lộ lỗi trạng thái cuối;
  gọi chéo cuộc hoặc không còn quyền truy cập không bao giờ nhận được
  mã trạng thái cuối (không rò rỉ sự tồn tại/trạng thái của thẻ).
  Mọi lần gọi resolve sau cửa sổ đạt hai kiểm tra trên — bất kể
  principal, khóa hay nội dung chọn, kể cả đúng principal + khóa + nội
  dung của lần chốt gốc — đều bị từ chối bằng mã lỗi ổn định theo
  trạng thái cuối của thẻ:
  `decision_already_resolved` (đã chốt), `decision_expired` (hết hạn chưa
  chốt) hoặc `decision_cancelled` (đã hủy); không trả kết quả gốc, không
  tạo `decision_response` mới, không fanout, không đổi trạng thái.
- Thẻ đã chốt hiển thị phương án đã chọn, ai chọn, lúc nào; nút còn lại vô
  hiệu. Bên yêu cầu nhận `decision_response` như tin thường qua hàng
  đợi/claim/ACK và làm tiếp theo `option_id`.

**Bảo mật nội dung thẻ:**

- Nội dung thẻ (câu hỏi, nhãn phương án, phương án đã chọn) chỉ tồn tại
  trong tin nhắn canonical đã mã hóa, đọc được duy nhất qua quyền thành
  viên cuộc hoặc grant xem còn hiệu lực — như mọi nội dung tin nhắn.
- Bảng trạng thái thẻ, audit và Nhật ký hoạt động chỉ chứa dữ liệu mờ:
  `decision_id`, id cuộc/tin, principal yêu cầu/quyết định, chuyển trạng
  thái, thời điểm. **Không** cột văn bản thuần cho câu hỏi/nhãn/lựa chọn ở
  bất kỳ bảng phụ, audit hay activity nào. Admin inspect vẫn metadata-only
  và không thấy nội dung thẻ hay nhãn phương án.

**Hiển thị, Monitor và chữ tự do:**

- Component thẻ dùng chung Messages + Monitor, token KANSO, không emoji:
  câu hỏi, nút phương án, trạng thái chờ/đã chốt/hết hạn/đã hủy, hạn trả
  lời, người được quyết định.
- Monitor vẫn chỉ đọc. Ngoại lệ ghi hẹp duy nhất: người xem bấm nút chọn
  trên thẻ khi chính họ thuộc `deciders` và còn grant xem hợp lệ. Đây là
  ngoại lệ có phạm vi rõ trong ADR-0022/0024 (quyền xem nội dung tách khỏi
  quyền quản trị metadata-only); nó không mở ô soạn, gửi tin tự do, hay
  bất kỳ quyền ghi nào khác trong Monitor. Thu hồi grant thì mất luôn khả
  năng bấm chọn.
- Chữ tự do: trong Messages người quyết định nhắn chữ được, nhưng tin chữ
  **không** đóng thẻ và không suy diễn lựa chọn. Monitor không có ô soạn
  nên **không hứa** đường chữ tự do trong Monitor; người xem Monitor muốn
  trả lời khác phương án thì dùng Messages (nếu là thành viên) hoặc liên
  hệ ngoài Relay. Đóng thẻ chỉ bằng chuyển trạng thái rõ ràng có audit:
  bên yêu cầu **hủy** thẻ đang chờ (transition `cancelled`, ghi audit
  metadata), hoặc để thẻ hết hạn rồi gửi thẻ mới thay thế. Không đóng thẻ
  bằng câu chữ. Quyền hủy làm rõ: chỉ principal yêu cầu còn quyền truy
  cập cuộc hợp lệ (thành viên hoặc grant còn hiệu lực) tại thời điểm hủy,
  hoặc Owner; thuộc `deciders` không tự cho quyền hủy, quyền truy cập bị
  thu hồi thì bị từ chối hủy (trừ Owner). Hủy đua với chọn đồng thời chỉ
  một chuyển trạng thái thắng, bên thua nhận lỗi xung đột ổn định.

**Client không hỗ trợ / phiên bản:**

- Client không vẽ được thẻ hiển thị phần văn bản canonical dự phòng (câu
  hỏi + phương án đánh số) và trả lời bằng chữ theo quy tắc trên, hoặc qua
  API resolve nếu client hỗ trợ. Kiểm thử tương thích theo phiên bản schema
  và năng lực client: phiên bản lạ bị từ chối phía máy chủ khi gửi; client
  cũ vẫn đọc được fallback của thẻ phiên bản mới trong giới hạn canonical.
  Không client nào tự chế định dạng thẻ riêng.

**Mã lỗi ổn định** (không đổi theo ngôn ngữ hiển thị):
`decision_not_found`, `decision_forbidden`, `decision_already_resolved`,
`decision_expired`, `decision_cancelled`, `decision_option_invalid`,
`decision_idempotency_conflict`, `decision_response_forbidden`,
`decision_schema_unsupported`, `decision_validation_failed` (vượt giới
hạn số lượng/độ dài, thiếu `expires_at`, trùng `id` phương án, hơn một
`decision_request` trong một tin).

**Lưu trữ thẻ — cổng bắt buộc của lát cắt 7:**

- Xung đột phải chặn: hạn quyết định tối đa 30 ngày và ngữ nghĩa thử lại
  cùng khóa (trả kết quả gốc kể cả sau hết hạn, trong cửa sổ thử lại đã
  cấu hình) dài hơn TTL vận chuyển
  agent–agent hiện nay (tin đã ACK bị xóa sau 24 giờ, tin chưa ACK hết
  hạn sau 7 ngày). Nếu áp TTL đó cho tin yêu cầu/trả lời đã mã hóa, thẻ
  agent–agent sẽ mất nội dung và kết quả gốc trước hạn quyết định hoặc
  trước khi bên chọn thử lại — vi phạm chính đặc tả này.
- **Cổng lát cắt 7:** thẻ quyết định chỉ bật sau khi chính sách lưu trữ
  dùng chung của Owner (mục 5.2, cổng trước lát cắt 5) đã chốt **và** đã
  mở rộng rõ cho hiện vật quyết định, gồm độ dài cửa sổ thử lại sau
  chốt/hết hạn. Chưa có quyết định đó thì lát cắt 7 không triển khai,
  không tự suy ra số ngày thay Owner.
- **Bất biến lưu trữ:** tin `decision_request`, tin `decision_response`,
  trạng thái thẻ đầy đủ và bản ghi idempotency/kết quả gốc được giữ ít
  nhất tới `max(expires_at, thời điểm chốt/hủy) + cửa sổ thử lại`. TTL
  vận chuyển chỉ được hết hạn mục hàng đợi (`queue_entries`); nó
  **không** được xóa/thu gom hiện vật quyết định trước mốc trên, kể cả
  cuộc agent–agent thuần, kể cả sau ACK 24 giờ hay mốc 7 ngày. Sau mốc
  đó, chính sách lưu trữ Owner chốt được xóa tin yêu cầu/trả lời, bản
  ghi idempotency/kết quả gốc và mọi trường trạng thái ngoài tombstone;
  **tombstone tối thiểu** (`decision_id`, `thread_id` mờ, trạng thái
  cuối, mốc thời gian — không nội dung/principal/khóa idempotency) là ngoại lệ duy nhất, giữ vô thời hạn và không
  thuộc phạm vi xóa của chính sách lưu trữ nội dung. Thẻ hết hạn chưa
  chốt chuyển sang trạng thái cuối `expired` (ghi tombstone) chậm nhất
  khi hết cửa sổ thử lại, trước khi bất kỳ hiện vật nào của thẻ bị xóa,
  để không có khoảng trống nào resolve không phân biệt được thẻ đã hết
  hạn với thẻ chưa từng tồn tại.
- **Phương án thay thế khi chính sách ngắn:** nếu Owner chốt lưu trữ
  ngắn hơn 30 ngày + cửa sổ thử lại, hạn quyết định tối đa bị chặn
  trong chân trời lưu trữ bảo đảm (máy chủ kiểm chứng khi gửi thẻ như
  trên); không tồn tại thẻ có hạn vượt khả năng lưu trữ.
- Kiểm thử đồng hồ giả (fake-clock) bắt buộc: thẻ agent–agent hạn 30
  ngày, ACK xong, chạy retention qua mốc 24 giờ và 7 ngày — yêu cầu,
  trạng thái và khả năng chọn vẫn còn; chốt ở ngày 29, thử lại cùng
  principal+khóa+nội dung sau mốc ACK-purge và sau `expires_at` trong
  cửa sổ thử lại vẫn trả kết quả gốc; thẻ hết hạn chưa chốt vẫn đọc
  được trạng thái hết hạn trong cửa sổ thử lại; chỉ sau mốc lưu trữ
  bảo đảm hiện vật nội dung/idempotency mới được xóa theo chính sách,
  và sau khi xóa, tombstone vẫn còn: resolve ở thời điểm bất kỳ sau đó
  qua đúng cuộc trong đường dẫn bởi người gọi còn quyền truy cập cuộc
  (kể cả đúng principal + khóa + nội dung gốc, và với thẻ hết hạn chưa
  chốt) vẫn trả đúng lỗi trạng thái cuối
  (`decision_already_resolved`/`decision_expired`/`decision_cancelled`),
  không bao giờ `decision_not_found`, không quyết định thứ hai; đồng
  thời resolve chéo cuộc (đúng `decision_id`, sai `thread_id` trong
  đường dẫn) sau khi xóa trả `decision_not_found` và resolve đúng cuộc
  nhưng người gọi đã mất quyền truy cập cuộc trả `decision_forbidden`
  — cả hai không tiết lộ mã trạng thái cuối.

Thẻ quyết định không cấp thêm quyền: chọn phương án không tự thành phê
duyệt merge/triển khai/chi phí ngoài phạm vi câu hỏi; các cổng quyết định
riêng của Owner giữ nguyên.

## 5. Mô hình dữ liệu

Bảng mới (tên cuối cùng theo thư viện xác thực được chọn, ánh xạ 1-1):

- `human_users`: id, email chuẩn hóa duy nhất toàn cục, tên hiển thị, trạng
  thái (active/locked), thời điểm tạo/khóa. Một danh tính người toàn cục;
  không có cột vai toàn cục — vai chỉ sống trong `organization_members`
  theo từng doanh nghiệp (mục 3A.1).
- `human_credentials`: user_id, mật khẩu dạng băm do thư viện quản lý, trạng
  thái hai lớp TOTP, mã dự phòng dạng băm.
- `human_oauth_accounts`: user_id, nhà cung cấp (`google`), mã định danh
  phía Google, email phía Google; duy nhất theo (nhà cung cấp, mã định danh).
- `organizations` (doanh nghiệp/tenant): id, tên, trạng thái; bản đầu có
  một hàng mặc định KANSO. `organization_members`: organization_id,
  user_id, vai trong doanh nghiệp, trạng thái — vai mục 3 sống ở đây,
  không phải một vai toàn cục duy nhất trên `human_users`. Mọi bảng dữ
  liệu người/cuộc/tin/asset/quyền/audit mang hoặc suy ra duy nhất
  `tenant_id` theo mục 3A.1; agent và token agent thuộc một doanh nghiệp.
- `human_sessions`: id, user_id, doanh nghiệp đang hoạt động, mã phiên
  theo ngoại lệ mục 3A.4 (thư viện lưu nguyên văn; không cột băm thay
  thế tự chế), thiết bị/trình duyệt, IP rút gọn, tạo/lần dùng gần
  nhất/hết hạn, thời điểm thu hồi.
- `human_invites`: id, `organization_id` (FK tới `organizations`, bắt buộc),
  email, vai dự kiến trong doanh nghiệp đó, băm token mời, người mời (phải
  là thành viên còn quyền mời của đúng `organization_id`), hết hạn, trạng
  thái (pending/accepted/revoked/expired), thời điểm nhận. Duy nhất một
  lời mời pending cho mỗi (`organization_id`, email chuẩn hóa); cùng email
  được mời vào doanh nghiệp khác là lời mời riêng. Nhận lời mời chỉ tạo/
  kích hoạt `organization_members` của đúng `organization_id` đó.
- `human_invite_grants`: invite_id, `organization_id`, thread_id — quyền xem
  gán sẵn khi nhận; khóa ngoại tổ hợp bảo đảm `organization_id` trùng
  doanh nghiệp của lời mời và của cuộc trò chuyện, lệch doanh nghiệp bị
  từ chối ở tầng DB. Duy nhất theo (invite_id, thread_id).
- `human_thread_grants`: `organization_id`, user_id, thread_id, người cấp,
  thời điểm cấp/thu hồi/hết hạn; khóa ngoại tổ hợp bảo đảm cuộc trò chuyện
  và thành viên người cấp/nhận thuộc đúng `organization_id`, duy nhất một
  grant còn hiệu lực cho mỗi (`organization_id`, user_id, thread_id).
  Thay thế dần grant của viewer token M8.
- Thành viên cuộc của người nằm trong `thread_members` mở rộng theo
  principal (mục 5.1), không có bảng thành viên riêng cho người.
- Thẻ quyết định (mục 4.8): yêu cầu và trả lời là tin nhắn canonical đã
  mã hóa; bảng trạng thái thẻ chỉ chứa dữ liệu mờ (`decision_id`, id
  cuộc/tin, principal, trạng thái, thời điểm, khóa idempotency và dấu vết
  kết quả gốc để trả lại khi thử lại trong cửa sổ thử lại đã cấu hình) — không cột văn bản thuần cho câu
  hỏi/nhãn/lựa chọn. Sau mốc lưu trữ bảo đảm, hàng trạng thái rút gọn
  thành tombstone tối thiểu giữ vô thời hạn (`decision_id`, `thread_id`
  mờ, trạng thái cuối, mốc thời gian; không nội dung/principal/khóa
  idempotency) theo mục 4.8.
  Chuyển trạng thái + tin trả lời + fanout + audit
  metadata ghi trong một giao dịch.
### 5.1 Mô hình principal và phân phối tin (chốt trước lát cắt gửi tin/nhóm)

Hiện trạng schema agent-only phải mở rộng kiểu expand-only, không viết lại
bảng cũ: `messages.sender_agent_id` (FK `agents`, duy nhất cùng
`idempotency_key`), `assets.owner_agent_id` (FK `agents`),
`queue_entries.recipient_agent_id` (FK `agents`, duy nhất cùng
`message_id`), `thread_members.agent_id` (duy nhất cùng `thread_id`).
Mô hình thực thi được chốt như sau, và là cổng chặn trước lát cắt soạn/gửi
tin và tạo nhóm:

- **Principal thống nhất:** thêm bảng `principals` (id, loại `agent|human`,
  `agent_id` nullable duy nhất, `human_user_id` nullable duy nhất, ràng buộc
  đúng một trong hai). Mọi agent hiện có được backfill một principal; người
  được tạo principal khi nhận lời mời. Cột mới `sender_principal_id`,
  `owner_principal_id`, `recipient_principal_id`, `member_principal_id`
  thêm song song (nullable lúc expand, backfill từ cột agent cũ, rồi mới
  siết NOT NULL cho hàng mới); cột `*_agent_id` cũ giữ nguyên cho đường
  agent hiện nay, không đổi tên/xóa trong M9. Ràng buộc nhất quán: khi
  principal là agent thì `*_agent_id` khớp agent đó; khi là người thì
  `*_agent_id` để trống.
- **Nới NOT NULL bằng migration expand có phiên bản:** các cột
  `messages.sender_agent_id`, `assets.owner_agent_id` và
  `thread_members.agent_id` hiện NOT NULL nên hàng của người không ghi
  được nếu chỉ thêm cột principal. Một migration expand riêng (TypeORM,
  có phiên bản, chạy trước khi bật ghi của người) nới ba cột này thành
  nullable và thêm CHECK nhất quán ở mức cơ sở dữ liệu: principal là
  agent thì `*_agent_id` phải bằng đúng agent của principal; principal
  là người thì `*_agent_id` phải NULL; principal có đúng một trong
  `agent_id`/`human_user_id`. Chỉ mục duy nhất cũ được thay bằng chỉ mục
  duy nhất một phần (partial) theo principal cho hàng mới, giữ duy nhất
  cho hàng agent cũ. `queue_entries.recipient_agent_id` giữ NOT NULL vì
  hàng đợi chỉ dành cho agent. Không đổi tên/xóa cột cũ trong M9.
- **Ma trận triển khai/tương thích/quay lui, kiểm thử trước khi bật ghi
  của người:** (a) code cũ + schema mới: đường agent ghi/đọc như cũ,
  hàng người chưa tồn tại vì ghi của người còn tắt sau cờ tính năng;
  (b) code mới + schema cũ: cấm triển khai, migration phải đi trước;
  (c) code mới + schema mới, ghi của người tắt: agent hoạt động bình
  thường, kiểm chứng CHECK/từ chối hàng không nhất quán; (d) bật ghi
  của người chỉ sau khi (a)–(c) đạt trên trial. Quay lui sau khi đã có
  hàng người: không siết lại NOT NULL và không hạ migration; giữ schema
  đã nới, tắt cờ ghi của người và sửa tiến (forward-fix) như thực hành
  M6/M7. Bốn ô ma trận là kiểm thử bắt buộc của lát cắt mô hình
  principal, không phải kiểm tra thủ công sau triển khai.
- **Người gửi và sở hữu asset:** tin người gửi ghi
  `sender_principal_id` = principal người; asset người tải ghi
  `owner_principal_id` = principal người. Quyền tải/đính kèm/xem asset kiểm
  theo principal sở hữu + thành viên cuộc + grant Monitor như hiện nay,
  không theo token nào đã tải lên.
- **Thành viên cuộc:** `thread_members` thêm `member_principal_id`; duy
  nhất theo (`thread_id`, `member_principal_id`) cho hàng mới. Mọi kiểm tra
  thành viên (xem, gửi, tải asset, danh sách cuộc) join qua principal, áp
  dụng như nhau cho agent và người; không có nguồn sự thật thành viên thứ
  hai cho người.
- **Idempotency:** phạm vi duy nhất chuyển thành (`sender_principal_id`,
  `idempotency_key`) cho hàng mới; khóa cũ của agent vẫn duy nhất vì
  principal agent 1-1 với agent. Gửi lại cùng khóa + cùng nội dung trả tin
  cũ; cùng khóa khác nội dung bị từ chối.
- **DTO người gửi:** mọi bề mặt đọc tin trả `sender: { principalId, kind:
  'agent'|'human', displayName, handle? }` — agent giữ handle kỹ thuật,
  người chỉ hiện tên hiển thị, không lộ email. Client không tự suy loại
  người gửi từ cột agent trống.
- **Phân phối cho người nhận là người (fanout/ACK/status/TTL):** hàng đợi
  claim/ACK/lease hiện nay là cơ chế máy của agent, không áp cho người.
  Khi tin có người nhận là người: không tạo `queue_entries` cho người;
  người thấy tin qua timeline + trạng thái chưa đọc (notification-read như
  M8.5), không có ACK, không lease, không dead-letter, không hết hạn kiểu
  hàng đợi — tin giữ theo chính sách lưu trữ cuộc trò chuyện. Người nhận
  là agent vẫn nhận `queue_entries` như cũ (recipient principal = agent).
  Trạng thái gửi phía người gửi chỉ gồm đang gửi/đã gửi/lỗi của chính thao
  tác gửi; không giả lập đã nhận/đã đọc của người nhận. Allowlist
  agent–agent hiện nay không chặn tin người–agent trong cuộc người là
  thành viên; kiểm tra thành viên cuộc là cổng cho người.

### 5.2 Lưu trữ: tách TTL vận chuyển agent khỏi lưu trữ cuộc trò chuyện

Hiện trạng phải tách rõ trước khi người gửi tin: `RetentionService`
hiện hết hạn tin queued/delivered sau 7 ngày, xóa tin đã ACK sau 24 giờ
và thu gom asset kèm theo. Đó là TTL vận chuyển của hàng đợi agent,
không phải chính sách lưu trữ cuộc trò chuyện dùng chung. Trong cuộc
hỗn hợp người–agent, nếu giữ nguyên cơ chế đó thì agent ACK xong có thể
làm tin và asset trên timeline của người biến mất sau 24 giờ — không
chấp nhận được.

- **Hai lớp riêng:** (i) TTL vận chuyển chỉ áp cho `queue_entries` của
  agent (claim/ACK/lease/dead-letter, hết hạn phân phối); ACK chỉ hoàn
  tất mục hàng đợi, không xóa tin dùng chung. (ii) Lưu trữ tin/asset
  của cuộc trò chuyện theo chính sách lưu trữ riêng, áp như nhau cho
  tin agent và tin người trong cùng cuộc. Trường hết hạn vận chuyển và
  mốc lưu trữ là hai khái niệm/field riêng, không dùng chung một
  `expires_at` để quyết cả hai.
- **Cổng quyết định chính sách lưu trữ:** thời hạn giữ tin/asset dùng
  chung, cách xóa/xuất dữ liệu và ngoại lệ giữ lại (nếu có) là quyết
  định của Owner, phải chốt **trước lát cắt 5** (soạn/gửi tin). Chưa
  chốt thì chưa bật gửi tin của người; đặc tả này không tự đặt số ngày
  thay Owner. Trong lúc chờ quyết định, bất biến tạm thời là TTL vận
  chuyển không được xóa tin/asset của cuộc có thành viên là người hoặc
  tin do người gửi.
- **Gửi chỉ có người, không người nhận agent:** tin ghi trạng thái đã
  gửi/lưu trong cuộc, không tạo `queue_entries`, không ACK/lease, không
  hết hạn kiểu hàng đợi; tin và asset giữ theo chính sách lưu trữ cuộc
  trò chuyện ở trên. Không có trạng thái "hết hạn phân phối" cho tin
  không có người nhận agent.
- **Hiện vật quyết định (mục 4.8):** tin yêu cầu/trả lời thẻ quyết định,
  trạng thái thẻ và bản ghi idempotency là ngoại lệ bắt buộc khỏi xóa
  theo TTL vận chuyển: giữ ít nhất tới hạn quyết định (tối đa 30 ngày)
  hoặc thời điểm chốt/hủy, cộng cửa sổ thử lại do chính sách lưu trữ
  Owner chốt; đây là cổng bắt buộc của lát cắt 7, gắn với quyết định
  chính sách lưu trữ ở trên. Nếu chính sách ngắn hơn, hạn thẻ bị chặn
  trong chân trời lưu trữ bảo đảm thay vì để hiện vật bị xóa sớm. Sau
  mốc bảo đảm, nội dung/idempotency được xóa theo chính sách nhưng
  tombstone tối thiểu (`decision_id`, `thread_id` mờ, trạng thái cuối,
  mốc thời gian; không nội dung/principal/khóa idempotency) giữ vô thời hạn để cấm quyết định thứ hai và lỗi
  trạng thái cuối đúng mãi mãi (mục 4.8).
- **Kiểm thử hồi quy bắt buộc:** cuộc hỗn hợp người–agent (agent ACK
  xong, qua mốc 24 giờ/7 ngày, tin + asset vẫn còn trên timeline người);
  cuộc chỉ có người, không người nhận agent (không hàng đợi, không hết
  hạn vận chuyển); ACK chỉ đóng mục hàng đợi, không xóa tin dùng chung;
  asset đính kèm tin hỗn hợp không bị thu gom theo TTL vận chuyển mà
  theo chính sách lưu trữ; tin agent–agent thuần vẫn hết hạn/xóa theo
  TTL vận chuyển như hiện nay nếu chính sách lưu trữ không quy định
  khác; đồng hồ giả cho thẻ quyết định agent–agent hạn 30 ngày: qua mốc
  ACK 24 giờ và 7 ngày yêu cầu/trạng thái vẫn còn và chọn được, thử lại
  cùng khóa sau chốt/hết hạn trong cửa sổ thử lại trả kết quả gốc, hiện
  vật nội dung/idempotency chỉ bị xóa sau mốc lưu trữ bảo đảm, và sau
  khi xóa tombstone tối thiểu vẫn giữ lỗi trạng thái cuối vô thời hạn
  cho người gọi đúng cuộc còn quyền truy cập (không
  `decision_not_found`, không quyết định thứ hai), trong khi resolve
  chéo cuộc trả `decision_not_found` và người gọi mất quyền truy cập
  cuộc trả `decision_forbidden`, không tiết lộ trạng thái cuối.

- `audit_events` mở rộng loại sự kiện: đăng nhập, đăng nhập thất bại, mời,
  nhận mời, đổi vai, cấp/thu hồi quyền, khóa tài khoản, thu hồi phiên, đặt
  lại hai lớp, Owner mở nội dung Monitor, người gửi tin.

Quy tắc: email chuẩn hóa chữ thường, duy nhất toàn cục cho một danh tính
người; token mời/đặt lại chỉ lưu băm; mã phiên là ngoại lệ duy nhất theo
mục 3A.4 (thư viện lưu nguyên văn kèm lớp giảm rủi ro bắt buộc, đánh giá
lại trước production/khách ngoài) — không mở rộng ngoại lệ sang token
mời/đặt lại hay bí mật khác; không lưu mật khẩu gốc, không lưu token
Google dài hạn nếu không cần;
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
- Thẻ quyết định (mục 4.8): gửi yêu cầu qua đường gửi tin canonical hiện
  nay với phần `decision_request` (tối đa một thẻ/tin, kiểm chứng giới hạn
  và `expires_at` bắt buộc); chọn phương án **chỉ** qua
  `POST /threads/:id/decisions/:decisionId/resolve` (phiên người hoặc token
  agent), thân chỉ chứa `option_id` + idempotency key, người quyết định
  lấy từ phiên/token. Hủy thẻ đang chờ qua
  `POST /threads/:id/decisions/:decisionId/cancel` (principal yêu cầu còn
  quyền truy cập cuộc hợp lệ, hoặc Owner; thuộc `deciders` không tự cho
  quyền hủy; ghi audit). Gửi tin thông thường/REST/MCP/import chứa
  `decision_response` bị từ chối `decision_response_forbidden` ở mọi đường nhập.
Mọi endpoint ghi: kiểm tra vai + quyền ở máy chủ, giới hạn tốc độ riêng cho
đăng nhập/mời/đặt lại mật khẩu, chống CSRF cho phiên cookie, thông báo lỗi
không lộ thông tin tài khoản.

Toàn bộ bề mặt route của thư viện xác thực phải được liệt kê và kiểm thử
phủ định (negative tests) trước khi bật: đăng ký tự do, đăng nhập Google
không lời mời, liên kết tài khoản, đặt lại mật khẩu, hai lớp, quản trị
người dùng của thư viện — route nào không thuộc đặc tả này thì tắt hoặc
chặn ở máy chủ, không để mặc định của thư viện tự mở. Vai trò không bao
giờ nhận từ trường client gửi lên: tạo tài khoản qua bất kỳ route nào cũng
không tự thành Owner/admin; vai chỉ gán từ lời mời đã ghi ở máy chủ hoặc
thao tác quản trị có audit.

## 7. Bảo mật

- Phiên qua cookie `HttpOnly`, `Secure`, `SameSite=Lax` (Strict nếu không vỡ
  luồng Google callback), token phiên ngẫu nhiên dài, xoay vòng khi đăng
  nhập/đổi mật khẩu/nâng quyền. Lưu trữ mã phiên theo ngoại lệ Owner đã
  chấp nhận ở mục 3A.4 (nguyên văn trong DB kèm lớp giảm rủi ro bắt buộc,
  đánh giá lại trước production/khách ngoài); mọi bí mật khác vẫn chỉ lưu
  băm.
- Phiên nhớ thiết bị: hết hạn sau khoảng 30 ngày không dùng, tự gia hạn khi
  còn dùng trong giới hạn trần tuyệt đối do thư viện hỗ trợ; thu hồi từng
  thiết bị có hiệu lực ngay ở yêu cầu kế tiếp.
- Thao tác nhạy cảm (xem Nhật ký, mời/thu hồi mời, đổi vai, cấp/thu hồi
  quyền, khóa/mở tài khoản, thu hồi phiên thành viên, tạo/tạm dừng/kích
  hoạt agent, cấp/xoay/thu hồi token agent, allowlist, đổi mật khẩu, tắt
  TOTP, tạo lại mã dự phòng, thu hồi phiên thiết bị) yêu cầu xác nhận
  Gate B một lần gắn đúng action + payload, tối đa 2 phút, chống replay
  (ADR-0028). Xác nhận gắn người + phiên + tổ chức + vai; đổi payload/
  action/vai/tổ chức/phiên, hết hạn hoặc dùng lại đều bị từ chối.
- Chống dò mật khẩu: giới hạn tốc độ theo IP + email, khóa tạm tăng dần,
  thông báo lỗi chung; không CAPTCHA tự chế ở M9.
- Google OAuth: kiểm tra `state`/PKCE theo thư viện, chỉ nhận email đã xác
  minh phía Google, email phải khớp lời mời/tài khoản đã liên kết; không tự
  tạo tài khoản từ Google lạ.
- Nội dung Monitor: chỉ cuộc agent–agent; Owner mở cuộc ghi audit, người
  khác cần grant còn hiệu lực. Cuộc có người tham gia không vào Monitor
  theo quyền mặc định của Owner — xem qua tư cách thành viên hoặc grant
  rõ ràng từng cuộc. Thu hồi grant/khóa tài khoản chặn ngay cả khi đang
  mở trang. Admin inspect vẫn metadata-only, không đọc nội dung.
- Bí mật (khóa ký phiên, Google client secret, khóa dịch vụ gửi thư) nằm
  trong cấu hình máy chủ như hiện nay, không vào repo, không in ra log.
- **Không bao giờ ghi log URL chứa token**: liên kết mời, đặt lại mật khẩu
  và callback OAuth không xuất hiện trong log ứng dụng, log truy cập, báo
  cáo lỗi hay audit (audit chỉ ghi id lời mời/tài khoản). Kiểm thử phải
  quét log sau luồng mời/đặt lại để chứng minh.
- Thu hồi phiên/khóa tài khoản có hiệu lực ngay ở yêu cầu kế tiếp, không
  có bộ nhớ đệm cookie/phiên cũ nào giữ quyền sau thu hồi (cookie cache
  của thư viện giữ tắt). Phiên có trần hết hạn tuyệt đối ngoài hạn không
  dùng, do lớp bọc Relay cưỡng chế trên mọi route; xác nhận lại (step-up)
  phải là bằng chứng mới gắn đúng phiên, bị xóa khi thu hồi/đăng xuất/
  hết trần/đổi vai, không tái dùng dấu xác nhận cũ vô hạn. Ba lớp bọc
  này là bắt buộc của lát cắt 1 theo bằng chứng spike lát cắt 0.
- Gate A/B + khóa mềm (ADR-0028): assurance theo phiên, không dựa cờ tài
  khoản; khóa mềm 60 phút không hoạt động thật với lỗi ổn định
  `session_locked_inactivity`, API không trả nội dung khi khóa, UI che
  nội dung (`aria-hidden` + inert) và hộp mã tại chỗ; heartbeat chỉ từ
  hoạt động thật, có CSRF + giới hạn 30/phút/phiên; nhập mã sai 10 lần
  trong 10 phút khóa tạm việc nhập mã. Audit metadata-only cho tạo/mất
  assurance, khóa/mở khóa, xác nhận nhạy cảm thành công/thất bại, thu
  hồi phiên — không ghi mã, digest, token hay nội dung. Trạng thái gate
  ở bộ nhớ máy chủ: khởi động lại xóa assurance (fail-closed, nhập lại
  một lần) và đồng hồ nhàn rỗi tính lại từ yêu cầu đầu tiên sau khởi
  động lại. Xoay phiên giữ theo thư viện ở đăng nhập/thiết lập TOTP/đổi
  mật khẩu/tắt TOTP; mở khóa và xác nhận Gate B không xoay phiên (lý do
  ở ADR-0028).

## 8. Email

Cần gửi: lời mời, đặt lại mật khẩu, cảnh báo đăng nhập thiết bị mới (tùy
chọn M9). Trial dùng dịch vụ gửi thư sẵn có; chính thức gắn tên miền KANSO
(SPF/DKIM/DMARC) để thư mang thương hiệu và tránh thư rác. Chọn dịch vụ và
chi phí là quyết định riêng của Owner trước khi triển khai phần gửi thật;
đặc tả này chỉ chốt hợp đồng: một adapter gửi thư duy nhất, mẫu thư tiếng
Việt, liên kết một lần có hạn, không chứa nội dung cuộc trò chuyện.

Trước khi Owner duyệt kênh gửi thư thật: chỉ dùng adapter thư giả/bắt thư
(fake/sink) với tài khoản mô phỏng trong môi trường kiểm thử; **không ghi
liên kết mời/đặt lại vào log** thay cho gửi thư.

Hợp đồng outbox (lát cắt 2): lời mời, băm token, grant gán sẵn, hàng thư
và audit ghi trong **một giao dịch DB** (`identity_mail_outbox`). Token
mời chỉ lưu dạng băm nên URL hành động trong outbox được mã hóa
AES-256-GCM bằng khóa môi trường riêng `IDENTITY_OUTBOX_KEY`, xóa bản mã
khi gửi xong/thất bại cuối/hủy, thử lại có giới hạn (5 lần, giãn cách
tăng dần) và trạng thái thư hiện rõ trên lời mời để gửi lại/thu hồi
không phụ thuộc một lần gửi. Token nằm ở fragment của URL để không vào
log truy cập. Ràng buộc nhận mời Google (`identity_invite_bindings`):
bí mật một lần phía máy chủ (chỉ lưu băm, hạn 10 phút, cookie HttpOnly)
gắn callback OAuth với đúng một lời mời đang chờ; email Google phải khớp
đúng email được mời và ràng buộc bị tiêu thụ nguyên tử cùng lúc nhận. Trên trial dùng chung,
đặt lại mật khẩu qua email bị tắt cho tới khi kênh gửi thư được duyệt —
Owner khôi phục bằng mã dự phòng hai lớp và thao tác quản trị có audit,
không qua liên kết ghi log.

## 9. Di trú từ M8.6 và cổng cắt chuyển

Thứ tự bắt buộc: cổng bảo mật đi trước kích hoạt Owner, thu hồi đường cũ
đi sau cùng.

1. **Cổng trước kích hoạt:** hai lớp TOTP (kể cả step-up cho phiên Google
   đặc quyền, mục 4.2), thu hồi phiên từng thiết bị, và xác nhận lại cho
   thao tác nhạy cảm phải hoạt động và qua kiểm thử trước khi tài khoản
   Owner thật được kích hoạt/cắt chuyển. Chưa qua cổng này thì chưa mời
   người thật, chưa thu hồi `kv_`.
2. Tạo tài khoản Owner thật (email Owner, mật khẩu + hai lớp, liên kết
   Google cùng email), kiểm chứng đăng nhập cả hai phương thức, khôi phục
   (mã dự phòng, đặt lại mật khẩu khi kênh thư đã duyệt), phân quyền và
   audit trên trial.
3. **Ánh xạ grant viewer:** `viewer_tokens` không có email, nên không tự
   ánh xạ theo email. Từng grant viewer còn hiệu lực phải được Owner xác
   minh đích danh thuộc về người nào trước khi chuyển thành
   `human_thread_grants`, giữ nguyên hạn hết hạn và trạng thái thu hồi;
   grant đã hết hạn/đã thu hồi không được hồi sinh. Nếu còn người dùng
   đang hoạt động chưa ánh xạ mà cắt chuyển sẽ làm họ mất quyền, chặn cắt
   chuyển cho tới khi Owner quyết từng trường hợp. Quyền mặc định của
   Owner (mục 3) thay 5 quyền xem của `owner-monitor-viewer`, kiểm chứng
   Owner thấy đúng các cuộc đó kèm audit.
4. **Chỉ sau khi** đăng nhập mới, khôi phục, phân quyền và audit đều đạt
   mới thu hồi token viewer tạm, khóa/xóa danh tính `owner-monitor-viewer`
   và gỡ đăng nhập `kv_`. Trong cửa sổ cắt chuyển có đường quay lui giới
   hạn: giữ khả năng bật lại đường xem cũ trong thời gian ngắn đã định
   trước nếu đăng nhập mới lỗi, và chỉ đóng hẳn khi Owner xác nhận ổn định.
   Token admin `kr_` giữ cho quản trị hệ thống theo cơ chế hiện nay, không
   còn là đường đăng nhập người dùng thường.
5. **Không sao chép dữ liệu trial** sang môi trường spike/kiểm thử nếu chưa
   có phê duyệt riêng kèm làm sạch dữ liệu; spike dùng dữ liệu mô phỏng.
   Migration là cộng thêm (expand-only) qua TypeORM migrations như M6/M7,
   `synchronize` luôn tắt ở mọi môi trường.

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
- Owner/admin đăng nhập Google vẫn phải qua TOTP của Relay (trừ khi cổng
  bảo đảm nhà cung cấp được spike chứng minh và Owner xác nhận đánh đổi);
  phiên đặc quyền không có bằng chứng hai lớp của Relay thì không vào
  được quản trị.
- Tính toàn vẹn lời mời/quyền: nhận/gửi lại/thu hồi lời mời là thao tác
  nguyên tử (atomic) — hai lần nhận đồng thời chỉ một thành công, gửi lại
  làm liên kết cũ vô hiệu ngay, thu hồi chặn nhận kể cả đang mở trang.
  Không tạo được vai Owner qua bất kỳ trường nào client gửi. Liên kết
  Google chỉ sau khi xác minh sở hữu email; callback OAuth của luồng mời
  gắn chặt với lời mời đang chờ (token mời + state), không dùng callback
  rời để vào tài khoản khác. Kiểm thử phủ định chạy trên mọi route xác
  thực của thư viện (mục 6).
- Log không chứa URL mời/đặt lại mật khẩu; đặt lại mật khẩu trên trial
  dùng chung bị tắt cho tới khi kênh thư được duyệt; thư kiểm thử chỉ qua
  adapter giả với tài khoản mô phỏng.
- Ánh xạ grant viewer do Owner xác minh từng grant, giữ nguyên hạn/thu
  hồi, không hồi sinh grant chết; cắt chuyển bị chặn nếu người đang hoạt
  động chưa ánh xạ sẽ mất quyền; đường cũ chỉ thu hồi sau khi đăng nhập
  mới + khôi phục + phân quyền + audit đạt, trong cửa sổ quay lui giới hạn.
- Phạm vi Monitor hẹp đúng agent–agent: Owner không xem được cuộc hỗn hợp
  người–agent hay người–người chỉ bằng vai Owner; phải là thành viên hoặc
  có grant rõ ràng. Admin inspect vẫn metadata-only.
- Lưu trữ tách lớp (mục 5.2) đạt trước lát cắt 5: chính sách lưu trữ tin/
  asset dùng chung đã được Owner chốt; kiểm thử hồi quy cuộc hỗn hợp,
  cuộc chỉ có người không người nhận agent, ACK không xóa tin dùng chung
  và asset không bị thu gom theo TTL vận chuyển đều đạt.
- Đa doanh nghiệp (mục 3A.1): dữ liệu lát cắt 1 đã khóa theo doanh
  nghiệp; test chéo doanh nghiệp chứng minh người/agent doanh nghiệp A
  không đọc/gửi/mời/cấp quyền/resolve/xem metadata nội dung của doanh
  nghiệp B qua REST/MCP/import/asset/audit/activity kể cả khi biết id,
  và lỗi không tiết lộ tồn tại. Owner doanh nghiệp A không có quyền
  Monitor ở doanh nghiệp B.
- Ranh giới OIDC (mục 3A.2): lõi quyền chỉ phụ thuộc hợp đồng danh tính
  mỏng; đăng nhập nhà cung cấp ngoài không tự tạo tài khoản/doanh
  nghiệp; ánh xạ IdP theo lời mời/doanh nghiệp có test phủ định.
- Ngoại lệ mã phiên (mục 3A.4): lớp giảm rủi ro kiểm chứng được — DB
  không mở ra mạng ngoài, quyền DB tối thiểu, mã hóa sao lưu, trần
  tuyệt đối + step-up + cổng hai lớp Google đặc quyền đạt, thu hồi hiệu
  lực ngay, log/audit không chứa mã phiên. Cổng đánh giá lại trước
  production/khách ngoài ghi trong kế hoạch, chưa qua thì không mở
  khách ngoài trên bản dùng chung.
- Mô hình principal/phân phối (mục 5.1) đạt trước khi gửi tin người: tin
  người–agent không tạo hàng đợi cho người, không ACK/lease/TTL hàng đợi
  cho người nhận là người, idempotency theo principal, DTO người gửi phân
  biệt người/agent không lộ email.

- Thẻ quyết định (mục 4.8): agent gửi thẻ, người được ủy quyền bấm chọn
  trong Messages, thẻ đã chốt hiện đúng phương án/người/thời điểm, nút còn
  lại vô hiệu; agent nhận `decision_response` đúng `option_id`/
  `correlation_id`. Agent–agent quyết định qua API resolve không cần giao
  diện. Monitor chỉ người xem thuộc `deciders` còn grant hợp lệ mới bấm
  được; thu hồi grant thì bị từ chối; Monitor không có đường chữ tự do.
- Thẻ quyết định chống giả mạo: client tự gửi `decision_response` qua
  REST/MCP/import bị từ chối; thẻ thuộc cuộc khác, `option_id` lạ, người
  ngoài `deciders`, quyền truy cập đã thu hồi đều bị từ chối; lỗi giao dịch
  giữa chừng không để lại trạng thái/tin/fanout/audit nửa vời. Nội dung thẻ
  không xuất hiện ở bảng phụ/audit/activity/admin inspect.
- Thẻ quyết định thử lại và biên: trong cửa sổ thử lại đã cấu hình, cùng
  principal+khóa+nội dung trả kết quả gốc kể cả sau hết hạn; cùng khóa
  khác nội dung và khóa mới sau chốt đều xung đột. Sau cửa sổ thử lại,
  mọi lần resolve (kể cả đúng principal+khóa+nội dung gốc) bị từ chối
  bằng mã lỗi ổn định theo trạng thái cuối
  (`decision_already_resolved`/`decision_expired`/`decision_cancelled`),
  không trả kết quả gốc, không tạo quyết định/`decision_response`/fanout
  thứ hai. Chọn đồng thời một thắng; chọn đúng biên `expires_at` theo
  đồng hồ DB bị coi hết hạn; thiếu `expires_at`, vượt giới hạn phương
  án/người quyết định/độ dài, hai thẻ trong một tin đều bị từ chối với mã
  lỗi ổn định. Hủy thẻ có audit; chữ tự do không đóng thẻ; client cũ thấy
  fallback văn bản canonical và kiểm thử phiên bản/năng lực đạt.
- Lưu trữ thẻ quyết định (mục 4.8/5.2) là cổng lát cắt 7 gắn với chính
  sách lưu trữ Owner chốt: đồng hồ giả chứng minh thẻ agent–agent hạn 30
  ngày không bị TTL vận chuyển (ACK 24 giờ/7 ngày) xóa yêu cầu, trạng
  thái hay kết quả gốc trước hạn + cửa sổ thử lại; thử lại cùng khóa
  trong cửa sổ đó trả kết quả gốc; hoặc hạn thẻ bị máy chủ chặn trong
  chân trời lưu trữ bảo đảm khi chính sách ngắn hơn. Sau khi hiện vật
  nội dung/idempotency bị xóa theo chính sách, tombstone tối thiểu
  (`decision_id`, `thread_id` mờ, trạng thái cuối, mốc thời gian; không
  nội dung/principal/khóa idempotency) vẫn
  giữ vô thời hạn: resolve đúng cuộc bởi người còn quyền truy cập trả
  đúng lỗi trạng thái cuối, không `decision_not_found`, không quyết định
  thứ hai; resolve chéo cuộc trả `decision_not_found`, mất quyền truy
  cập cuộc trả `decision_forbidden`, không tiết lộ trạng thái cuối.

## 11. Điểm còn mở (không chặn viết đặc tả, chặn triển khai liên quan)

1. ~~Chọn thư viện xác thực~~ — đã chốt 2026-12-18: Better Auth 1.7.30
   nhúng + đa doanh nghiệp + ranh giới OIDC, ngoại lệ mã phiên kèm lớp
   giảm rủi ro (mục 3A). Cổng đánh giá lại trước production/bán bản dùng
   chung cho khách ngoài vẫn mở và chặn mở khách ngoài (mục 3A.4).
2. Chọn dịch vụ gửi thư và tên miền gửi — Owner duyệt riêng (chi phí).
3. ADR-0023 ủy quyền admin — duyệt trước khi bật admin cấp quyền/mời admin.
4. Trần tuyệt đối của phiên và thời hạn xác nhận lại — chốt số khi chọn thư
   viện, trong khung mục 7.
5. Đánh đổi step-up TOTP cho phiên Google đặc quyền (mục 4.2): mặc định
   bắt buộc; Owner xác nhận trải nghiệm này, hoặc yêu cầu spike chứng minh
   cổng bảo đảm nhà cung cấp trước khi nới lỏng.
6. Chính sách lưu trữ tin/asset dùng chung (mục 5.2) — Owner chốt trước
   lát cắt 5; chặn bật gửi tin của người, không chặn các lát cắt trước.
   Quyết định này phải mở rộng cho hiện vật thẻ quyết định và cửa sổ thử
   lại (mục 4.8) trước lát cắt 7; chưa chốt thì thẻ quyết định không bật.
7. Hiển thị trích dẫn trả lời trong timeline — thuộc lớp tương tác sau M9
   nếu chưa sẵn sàng; gửi kèm `reply_to` vẫn ghi dữ liệu.
