# KANSO Relay — Kế hoạch giai đoạn trung gian UI trước M9

**Ngày lập:** 17/12/2026
**Trạng thái:** Owner đã duyệt bộ mặc định M8.5 ngày 17/12/2026; chưa code/merge/deploy.
**Mục đích:** Chuẩn hoá UI và bổ sung các năng lực backend còn thiếu để giao diện đã chốt có dữ liệu thật, trước khi M9 mở đăng nhập con người và gửi tin thật.

Tài liệu đầu vào:

- `UI-CHOT-M8.md` — bản chốt UI, menu, logic Messages/Monitor, component dùng chung.
- `screen-spec-m8.md` — đặc tả từng màn hình và vị trí thành phần.
- `wireframes-m8.md` / `wireframes-m8.html` — wireframe cho agent và bản trực quan.
- `color-tokens.css` — KANSO Soft Neutral v1.0.
- `global-tokens.css` — typography, spacing, radius, shadow, icon, layout, motion và trạng thái theo hướng iOS/Scandinavian Minimalism.

## 1. Kết luận đánh giá

UI đã chốt **vượt trước backend hiện tại**. Phần lõi hội thoại đã có nền, nhưng một số màn hình trong đặc tả chưa có dữ liệu/quyền/API tương ứng. Nếu code UI ngay toàn bộ mà không bổ sung backend, sẽ phải dùng dữ liệu giả hoặc dựng màn hình trống, sau đó sửa lại khi M9 làm danh tính con người.

Giai đoạn trung gian nên tách thành hai lớp đi song song nhưng nghiệm thu theo lát cắt dọc:

1. **Chuẩn hoá UI dùng chung:** token toàn cục, component dùng chung, shell 6 menu, bố cục 3 cột, cột phải, trạng thái tải/trống/lỗi/không quyền, mobile panel.
2. **Bổ sung backend tối thiểu cho UI:** danh bạ, thông báo trong ứng dụng, hồ sơ/tùy chọn, hoạt động tổng hợp, tìm kiếm có kiểm soát, hiện diện, quản trị grant/role/token/audit qua UI.

M9 sau đó tập trung vào phần còn lại có rủi ro danh tính cao: đăng nhập SaaS cho con người, phiên đăng nhập, gửi tin/file từ Messages, tạo nhóm và quyền tham gia thật. Không nên trộn toàn bộ M9 vào giai đoạn trung gian.

Tên gọi đề xuất: **M8.5 — UI Foundation & Backend Readiness**. Tên này chỉ là đề xuất đặt tên để dễ trao đổi; cần anh Trần chốt nếu ghi vào roadmap chính thức.

## 2. Hiện trạng backend so với UI đã chốt

### 2.1. Đã có nền dùng được

| Năng lực | Hiện trạng | UI dùng được ngay |
|---|---|---|
| Agent và token agent | Đã có agent, token riêng, allowlist, trạng thái hoạt động/khóa ở mức hệ thống | Directory phần Agents; Settings phần token agent ở mức danh sách/thu hồi nếu API quản trị đủ |
| Hội thoại 1-1/nhóm | Đã có thread, thành viên, DM và nhóm agent | Messages/Monitor danh sách và timeline |
| Tin nhắn có cấu trúc | Canonical typed messages, text/data, reply reference ở mức dữ liệu | Bong bóng tin, dữ liệu/code block, trích dẫn cơ bản |
| File/hình/video | M7 asset upload/download, MIME thật, giới hạn 50 MiB/file, 10 asset/tin, mã hoá phía máy chủ | Đính kèm trong timeline; tab Tài liệu nếu bổ sung truy vấn theo thread |
| Monitor chỉ đọc | Viewer token `kv_`, grant theo thread, loại thread viewer tham gia, audit xem nội dung | Monitor danh sách/chi tiết chỉ đọc |
| Quản trị metadata | Admin inspect metadata-only, không đọc nội dung | Audit/metadata ở mức hạn chế; không thay thế quyền Monitor |
| Hàng đợi/ACK/dead-letter | Có queue, claim/ACK, dead-letter, health | Hoạt động hệ thống/agent ở mức sự kiện kỹ thuật nếu chuẩn hoá thành activity feed |
| Audit nền | Có audit cho hành động quản trị và xem Monitor | Settings/Audit và một phần tab Hoạt động |

### 2.2. Có một phần, cần chuẩn hoá trước khi lên UI

| Hạng mục | Khoảng trống | Việc cần làm |
|---|---|---|
| Danh sách hội thoại | Thiếu hợp đồng dữ liệu ổn định cho preview, thời gian tin cuối, số chưa đọc, loại Cá nhân/Trực tiếp/Nhóm, avatar nhóm xếp chồng | API danh sách trả đủ trường hiển thị; sửa lỗi state Messages lúc hiện/lúc trống; phân trang và sắp xếp nhất quán |
| Timeline | Đã đọc được tin nhưng cần chuẩn hoá người gửi, vai trò, thời gian, đính kèm, trạng thái gửi/đã nhận, liên kết nhảy tới tin | Hợp đồng timeline dùng chung Messages/Monitor; chỉ khác quyền và căn bong bóng |
| Tab Tài liệu | Asset đã lưu theo tin/thread nhưng chưa chắc có API liệt kê/lọc theo thread, thumbnail, người gửi, dung lượng, liên kết trong tin | API tài liệu theo thread + lọc Hình/Video/File/Liên kết; kiểm tra quyền trước khi trả metadata/tải file |
| Tab Thông tin | Có thành viên thread nhưng thiếu vai trò hiển thị, phòng ban, mô tả, trạng thái hiện diện, quyền của người xem | Bổ sung trường hồ sơ tối thiểu và quyền hiệu lực trong API chi tiết thread |
| Tab Hoạt động | Audit/queue/message events rời rạc, chưa phải activity feed đọc nhanh | Chuẩn hoá sự kiện hoạt động: chủ thể, hành động, đối tượng, thời gian, trạng thái, liên kết tới tin/thread |
| Settings quản trị | Có API cấp viewer token/grant ở mức backend nhưng chưa có UI Owner tự thao tác; role con người chưa hoàn chỉnh | UI quản trị grant trước; role/token/audit theo quyền; mọi thao tác ghi audit |
| Đăng nhập hiện tại | Dán `kv_` chỉ phù hợp thử nghiệm nội bộ | Giai đoạn trung gian giữ cơ chế chuyển tiếp nhưng chuẩn hoá màn hình/token; M9 thay bằng đăng nhập SaaS |

### 2.3. Chưa có hoặc chưa đủ cho UI đã chốt

| Màn hình/tính năng | Backend còn thiếu | Mức ưu tiên trong giai đoạn trung gian |
|---|---|---|
| Directory — Humans | Chưa có danh tính con người hoàn chỉnh, hồ sơ, phòng ban, trạng thái | Chuẩn bị mô hình dữ liệu/API đọc; tạo/sửa người dùng thật có thể chờ M9 nếu chưa chốt đăng nhập |
| Directory — Departments | Chưa có thực thể phòng ban và quan hệ thành viên | Làm đơn giản theo Agent Standard: 9 phòng ban đã chốt, chỉ tên/thành viên/trạng thái kích hoạt; không cây tổ chức, không quyền phức tạp theo phòng ban |
| Notifications | Chưa có thông báo trong ứng dụng, trạng thái đã đọc/chưa đọc, lọc Monitor/Hệ thống, deep link | Bổ sung notification inbox tối thiểu, không làm push/realtime vội |
| Profile | Chưa có hồ sơ con người, đổi mật khẩu, 2FA, phiên đăng nhập, tùy chọn giao diện/thông báo | Chỉ làm khung + tùy chọn không phụ thuộc danh tính nếu cần; phần bảo mật/phiên thuộc M9 |
| Search | Chưa có tìm kiếm hội thoại/tin nhắn/tài liệu; nội dung mã hoá làm tìm kiếm toàn văn nhạy cảm | Bắt đầu bằng tìm kiếm metadata/danh bạ/tài liệu; tìm nội dung cần quyết định riêng về quyền, mã hoá và audit |
| Presence | Chưa có trạng thái online/đang xử lý/ngoại tuyến đáng tin cậy cho người/agent | Định nghĩa nguồn trạng thái và thời gian hết hạn; không hiển thị chấm xanh giả |
| Unread/read status | Chưa có trạng thái đã đọc theo người xem cho Messages/Monitor/Notifications | Bổ sung read marker theo danh tính; tách khỏi ACK kỹ thuật của agent |
| Admin grants UI | Backend có grant nhưng thiếu trải nghiệm cấp/thu hồi/hết hạn/danh sách hiệu lực cho Owner | Ưu tiên cao vì đang phải thao tác thủ công ngoài UI |
| Role management | Vai trò Owner/Admin/Participant/Viewer mới ở hướng chốt, chưa thành hệ quyền đầy đủ | Chốt ma trận quyền tối thiểu trước khi code Settings |
| Realtime | WebSocket đã được đưa ra ngoài phạm vi hiện tại | Không đưa vào giai đoạn trung gian; dùng làm mới có kiểm soát/polling nhẹ nếu cần |

## 3. Nguyên tắc triển khai giai đoạn trung gian

1. **Component trước, màn hình sau:** dựng token và component dùng chung trước; Messages/Monitor dùng cùng shell, danh sách, bong bóng, đính kèm, cột phải.
2. **Không inline style và không giá trị thô ngoài token:** mọi màu, chữ, khoảng cách, bo góc, bóng, icon, motion lấy từ `global-tokens.css` và `color-tokens.css`.
3. **shadcn/ui là nền component, không phải bản sắc:** tùy biến bằng token KANSO; không để giao diện mặc định thư viện lấn át KANSO Soft Neutral.
4. **UI/UX Pro Max là skill rà soát:** dùng để kiểm tra layout, typography, responsive, trạng thái; không thay thế đặc tả đã chốt.
5. **Line icon một hệ, không emoji:** sidebar, nút, trạng thái, thông báo, hoạt động đều dùng cùng hệ icon nét mảnh.
6. **Không dữ liệu giả trong bản nghiệm thu:** màn hình nào chưa có backend thì ghi rõ “chưa có dữ liệu/quyền” hoặc ẩn theo quyền, không dựng số liệu mẫu như thật.
7. **Quyền kiểm tra ở backend:** UI ẩn nút không thay thế kiểm tra quyền; Monitor mặc định đóng, chỉ thread có grant hiệu lực mới hiện.
8. **Audit cho hành động nhạy cảm:** cấp/thu hồi grant, xem Monitor, quản trị token/role, tải tài liệu nhạy cảm phải ghi audit.
9. **Lát cắt dọc nhỏ:** mỗi lát gồm API + UI + kiểm thử + ảnh chụp QC; không làm toàn bộ backend rồi mới ghép UI.
10. **Giữ M9 sạch:** giai đoạn trung gian không tự mở gửi tin con người, tạo nhóm con người, đăng nhập mật khẩu/2FA nếu chưa có quyết định M9.

## 4. Kế hoạch theo lát cắt

### Lát 0 — Chốt hợp đồng UI/API và ma trận quyền

**Mục tiêu:** tránh code UI trên dữ liệu suy đoán.

Việc làm:

- Chốt danh sách component dùng chung và props/trạng thái: app shell, sidebar, conversation list, message bubble, attachment, right rail, avatar/avatar nhóm, button, input, filter tabs, empty/error/loading/no-permission.
- Chốt hợp đồng API đọc cho danh sách hội thoại, timeline, chi tiết thread, tài liệu, hoạt động.
- Chốt ma trận quyền tối thiểu: Owner, Admin, Participant/Member, Viewer/Monitor; quyền xem Directory, Notifications, Settings, Profile, grant, token, audit.
- Chốt nhãn lọc: Messages = Tất cả/Cá nhân/Nhóm; Monitor = Tất cả/Trực tiếp/Nhóm.
- Chốt quy tắc avatar nhóm xếp chồng + badge số thành viên.
- Chốt trạng thái hiện diện và chưa đọc: nguồn dữ liệu, thời gian hết hạn, khi nào không hiển thị.

Nghiệm thu:

- Có bảng API/field/quyền cho từng màn hình.
- Không còn trường UI nào phải lấy từ dữ liệu giả.
- Các quyết định còn mở được ghi thành câu hỏi Owner, không tự suy diễn trong code.

### Lát 1 — Token toàn cục và component dùng chung

**Mục tiêu:** một bộ nền UI thống nhất cho mọi màn hình.

Việc làm:

- Đưa `color-tokens.css` và `global-tokens.css` vào repo theo cơ chế token của web app; ánh xạ sang biến CSS/Tailwind/shadcn theme.
- Cài/hoàn thiện shadcn/ui component nền cần thiết: button, input, tabs, avatar, badge, card, dialog/sheet, dropdown, tooltip, skeleton, empty state.
- Tạo component KANSO dùng chung: `AppShell`, `SidebarNav`, `ConversationList`, `ConversationListItem`, `MessageBubble`, `AttachmentCard`, `RightRail`, `ActivityRow`, `GroupAvatar`, `StatusDot`, `FilterTabs`, `EmptyState`, `ErrorState`, `LoadingState`.
- Thay toàn bộ icon emoji/lạc hệ bằng line icon một hệ.
- Chuẩn hoá màn đăng nhập chuyển tiếp theo màu KANSO, nhưng không giả lập đăng nhập SaaS khi backend chưa có.
- Thêm kiểm tra tự động nếu khả thi: cấm inline style/giá trị màu thô ngoài token trong component mới; kiểm tra line-count/responsibility theo ES-21/ES-22.

Nghiệm thu:

- Messages và Monitor dùng cùng component; chỉ khác dữ liệu, quyền, căn bong bóng và composer/read-only.
- Không còn emoji icon trong sidebar/nút/trạng thái.
- Ảnh chụp desktop/mobile khớp token, typography iOS, khoảng trắng và mật độ SaaS.
- Component có trạng thái hover/focus/disabled/selected/loading/error rõ ràng.

### Lát 2 — Shell 6 menu, bố cục 3 cột và sửa ổn định danh sách

**Mục tiêu:** giao diện chính đúng khung đã chốt và không mất dữ liệu khi chuyển màn.

Việc làm:

- Sidebar đủ Messages, Monitor, Directory, Notifications, Settings, Profile; mục chưa có backend đầy đủ phải có trạng thái quyền/chưa sẵn sàng rõ ràng, không hiện dữ liệu giả.
- Desktop hội thoại đủ sidebar + danh sách + timeline + cột phải Thông tin/Tài liệu/Hoạt động.
- Mobile: danh sách/timeline là màn riêng; cột phải mở panel/sheet; điều hướng dưới gồm Messages, Monitor, Directory, Notifications, Profile; Settings trong Profile/menu phụ theo quyền.
- Sửa lỗi Messages lúc hiện 4 hội thoại, lúc trống 0 sau khi qua Monitor rồi quay lại; giữ bộ lọc và hội thoại đang chọn theo quy tắc rõ ràng.
- Danh sách hội thoại có avatar/avatar nhóm, tên, preview, thời gian, badge chưa đọc khi backend có read marker, trạng thái chọn.
- Monitor chỉ hiện thread có grant; thread chưa cấp quyền không xuất hiện và không lộ metadata.

Nghiệm thu:

- Chuyển Messages ↔ Monitor nhiều lần không làm mất danh sách hoặc đổi nhãn lọc ngoài ý người dùng.
- Desktop không ẩn mất cột phải; mobile mở được cột phải qua panel.
- Monitor 1-1 cố định trái/phải; Monitor nhóm tất cả agent bên trái; Messages con người bên phải khi có dữ liệu participant.
- Trạng thái tải/trống/lỗi/không quyền phân biệt rõ.

### Lát 3 — Cột phải đọc nhanh: Thông tin, Tài liệu, Hoạt động

**Mục tiêu:** người dùng nắm hội thoại nhanh mà không cuộn timeline.

Backend bổ sung:

- API chi tiết thread: loại hội thoại, thành viên, vai trò hiển thị, phòng ban nếu có, quyền của người xem, thời điểm tạo/cập nhật, số thành viên, mô tả.
- API tài liệu theo thread: lọc Tất cả/Hình/Video/File/Liên kết; tên, loại, dung lượng/thời lượng, người gửi, thời gian, quyền mở/tải.
- API hoạt động theo thread: sự kiện gọn gồm chủ thể, hành động, đối tượng, thời gian, trạng thái, liên kết tới tin/thread.
- Chuẩn hoá sự kiện từ message, asset, grant, audit, queue/ACK thành activity type dễ đọc; không lộ nội dung nhạy cảm trong metadata.

UI bổ sung:

- Tab Thông tin: avatar/tên/loại, quyền người xem, thành viên + role + trạng thái.
- Tab Tài liệu: lưới thumbnail hình/video, danh sách file/liên kết, trạng thái thiếu quyền/lỗi tải.
- Tab Hoạt động: hàng gọn SaaS, icon nhỏ, nội dung một dòng, thời gian phụ, hairline; bấm nhảy tới mốc liên quan khi có liên kết.

Nghiệm thu:

- Cột phải hiện dữ liệu thật của thread đang chọn, đổi thread thì đổi dữ liệu, không giữ dữ liệu cũ.
- Tài liệu chỉ hiện/tải được khi người xem có quyền thread/grant tương ứng.
- Hoạt động không phải thẻ lớn; mật độ đọc nhanh như SaaS.
- Không lộ nội dung thread chưa được cấp quyền qua tài liệu/hoạt động/metadata.

### Lát 4 — Directory tối thiểu có dữ liệu thật

**Mục tiêu:** danh bạ agent/người/phòng ban dùng để tìm đúng đối tượng giao tiếp và quản trị.

Backend bổ sung:

- API Directory đọc: Humans, Agents, Departments; tìm theo tên, role, phòng ban; lọc trạng thái.
- Departments theo Agent Standard đã chốt: 9 phòng ban, phân biệt cơ cấu đã duyệt với phòng ban đã kích hoạt và agent được bổ nhiệm. Mô hình backend tối thiểu chỉ gồm tên phòng ban, danh sách thành viên và trạng thái kích hoạt; không cây tổ chức cha/con, không phân quyền phức tạp theo phòng ban, không quy trình phê duyệt riêng. Phòng ban ở giai đoạn này chỉ để lọc danh bạ và hiển thị thuộc về đâu.
- Trường hồ sơ tối thiểu: tên hiển thị, loại, role/chức danh, phòng ban, mô tả trách nhiệm, trạng thái, avatar.
- Quyền xem Directory theo vai trò; không lộ token, email nhạy cảm hoặc metadata quản trị cho người không có quyền.

UI bổ sung:

- Cột danh sách Directory + cột chi tiết.
- Tab Humans/Agents/Departments, tìm kiếm, lọc trạng thái.
- Hành động theo quyền: nhắn tin khi M9 sẵn sàng, xem hội thoại liên quan, dẫn tới Settings để cấp quyền Monitor.
- Nếu Humans/Departments chưa có dữ liệu thật, hiện trạng thái trống có hướng dẫn thay vì dữ liệu mẫu.

Nghiệm thu:

- Agents hiện từ dữ liệu thật; Humans/Departments chỉ hiện khi có bản ghi thật.
- Tìm kiếm danh bạ không tìm vào nội dung tin nhắn.
- Directory không tự cấp quyền Monitor; thao tác cấp quyền vẫn ở Settings và có audit.

### Lát 5 — Notifications và trạng thái chưa đọc

**Mục tiêu:** người dùng biết việc mới mà không phải kiểm tra từng hội thoại.

Backend bổ sung:

- Bảng/API thông báo trong ứng dụng: người nhận, loại sự kiện, tiêu đề, mô tả ngắn, thời gian, trạng thái đã đọc, liên kết thread/sự kiện.
- Sự kiện tạo thông báo tối thiểu: tin mới trong hội thoại tham gia, grant Monitor được cấp/thu hồi, lỗi hệ thống/agent cần chú ý, thông báo quản trị.
- Read marker cho thông báo và hội thoại; tách khỏi ACK kỹ thuật của agent.
- Lọc Tất cả/Chưa đọc/Monitor/Hệ thống; đánh dấu đã đọc một mục/tất cả.
- Kiểm tra quyền khi mở thông báo Monitor: chỉ mở thread còn grant hiệu lực.

UI bổ sung:

- Màn Notifications với danh sách gọn, chấm chưa đọc, icon loại sự kiện, thời gian.
- Badge số chưa đọc trên sidebar khi có dữ liệu thật.
- Bấm thông báo mở đúng hội thoại/sự kiện; nếu quyền đã bị thu hồi thì hiện trạng thái không quyền, không lộ nội dung.

Nghiệm thu:

- Thông báo không gửi tới người không có quyền xem thread/sự kiện.
- Đã đọc/chưa đọc đồng bộ giữa danh sách thông báo, badge sidebar và danh sách hội thoại.
- Không dùng push/realtime trong lát này nếu chưa có quyết định riêng.

### Lát 6 — Settings quản trị: grant, role, token agent, audit

**Mục tiêu:** Owner tự quản trị quyền trong UI, không thao tác thủ công ngoài hệ thống.

Backend bổ sung/chuẩn hoá:

- API danh sách/cấp/thu hồi/hết hạn grant Monitor theo người xem và thread/nhóm thread.
- API người dùng/vai trò ở mức tối thiểu theo ma trận quyền đã chốt; khóa/mở tài khoản nếu thuộc phạm vi giai đoạn này.
- API token agent: danh sách, trạng thái, tạo mới, thu hồi, lần dùng gần nhất; token mới chỉ hiện một lần qua luồng bảo mật, không hiện lại token cũ.
- API audit lọc theo người, hành động, thread, thời gian, kết quả.
- Kiểm tra quyền Owner/Admin ở backend cho mọi thao tác; ghi audit đầy đủ.

UI bổ sung:

- Settings menu phụ: Người dùng & vai trò, Quyền Monitor, Token agent, Audit, Hệ thống.
- Quyền Monitor: chọn người xem, chọn hội thoại/nhóm, thời hạn, cấp/thu hồi, danh sách grant hiệu lực.
- Token agent: trạng thái rõ ràng, xác nhận trước khi thu hồi, không hiển thị token cũ.
- Audit: hàng sự kiện gọn, lọc nhanh, không lộ nội dung tin nhắn.

Nghiệm thu:

- Owner cấp grant trong UI thì Monitor hiện đúng thread; thu hồi thì thread biến mất và không mở được nội dung.
- Admin chỉ làm trong phạm vi được cấp; Viewer/Participant không vào được khu quản trị.
- Mọi cấp/thu hồi/xem Monitor/tạo/thu hồi token đều có audit.
- Không token/secret nào xuất hiện trong log, ảnh chụp QC hoặc báo cáo.

### Lát 7 — Profile và tùy chọn cá nhân không phụ thuộc M9

**Mục tiêu:** hoàn thiện khung hồ sơ mà không giả lập bảo mật chưa có.

Việc làm:

- Hiển thị avatar, tên, vai trò, email/định danh nếu backend có.
- Tùy chọn giao diện/thông báo ở mức lưu theo danh tính hiện tại nếu có nơi lưu an toàn.
- Nút đăng xuất rõ ràng, line icon.
- Đổi mật khẩu, 2FA, phiên đăng nhập chỉ làm khi M9 có danh tính/phiên thật; giai đoạn trung gian ghi rõ chưa sẵn sàng hoặc ẩn theo quyền.

Nghiệm thu:

- Profile không hiển thị chức năng bảo mật giả.
- Tùy chọn đã lưu được áp dụng lại sau khi tải lại trang nếu thuộc phạm vi lát này.
- Đăng xuất xóa session/token phía trình duyệt theo cơ chế hiện hành và quay về màn đăng nhập.

### Lát 8 — Search và Presence có kiểm soát

**Mục tiêu:** bổ sung khả năng tìm và nắm trạng thái mà không phá quyền/mã hoá.

Search:

- Giai đoạn đầu tìm trong Directory, tên hội thoại, metadata tài liệu, liên kết và sự kiện hoạt động được phép xem.
- Tìm nội dung tin nhắn chỉ triển khai sau quyết định riêng về mã hoá, chỉ mục, quyền, audit và thời gian lưu.
- Kết quả tìm kiếm phải lọc theo quyền trước khi trả về; không lộ tiêu đề/preview của thread không có quyền.

Presence:

- Định nghĩa trạng thái: đang hoạt động, đang xử lý, ngoại tuyến, không rõ.
- Nguồn trạng thái cho agent dựa trên heartbeat/queue/claim gần nhất; cho con người dựa trên phiên/hoạt động khi M9 sẵn sàng.
- Có thời gian hết hạn; quá hạn thì chuyển “không rõ/ngoại tuyến”, không giữ chấm xanh cũ.
- Presence chỉ là tín hiệu vận hành, không dùng để suy diễn năng suất hay giám sát cá nhân ngoài phạm vi đã chốt.

Nghiệm thu:

- Tìm kiếm không trả kết quả ngoài quyền.
- Presence đổi trạng thái đúng khi agent ngừng heartbeat/quá hạn.
- UI phân biệt “đang xử lý” với “đang hoạt động” và “không rõ”.

### Lát 9 — QC tổng thể và bàn giao sang M9

**Mục tiêu:** chứng minh UI nền đủ ổn để M9 chỉ thêm danh tính/gửi tin.

Việc làm:

- Chụp QC desktop/mobile cho Login chuyển tiếp, Messages, Monitor Trực tiếp, Monitor nhóm, Directory, Notifications, Settings, Profile, cột phải ba tab.
- Đối chiếu ảnh mẫu Monitor 1-1, wireframe, token màu và global tokens.
- Kiểm thử quyền: chưa grant, grant hết hạn, thu hồi grant, viewer là thành viên thread, Admin ngoài phạm vi, token agent bị thu hồi.
- Kiểm thử dữ liệu: danh sách rỗng, nhiều hội thoại, nhóm nhiều thành viên, file/hình/video/liên kết, hoạt động dài, tên dài, preview dài.
- Ghi rõ phần còn lại cho M9: đăng nhập SaaS, phiên, gửi tin/file, tạo nhóm, mời thành viên, bảo mật hồ sơ.

Nghiệm thu:

- Không còn màn hình chính nào dùng dữ liệu giả để đạt hình thức.
- UI đạt đặc tả component/token/icon/bố cục; lỗi còn lại được ghi thành danh sách có mức độ, không giấu trong báo cáo.
- Backend API/quyền/audit đủ để M9 không phải dựng lại shell/component.

## 5. Thứ tự ưu tiên đề xuất

1. **Lát 0:** hợp đồng UI/API và ma trận quyền.
2. **Lát 1:** token + component dùng chung.
3. **Lát 2:** shell 6 menu + 3 cột + sửa state danh sách.
4. **Lát 3:** cột phải Thông tin/Tài liệu/Hoạt động.
5. **Lát 6:** Settings quản trị grant/role/token/audit, vì đang là điểm nghẽn vận hành thật.
6. **Lát 4:** Directory dữ liệu thật.
7. **Lát 5:** Notifications + chưa đọc.
8. **Lát 7:** Profile/tùy chọn không phụ thuộc M9.
9. **Lát 8:** Search metadata + Presence.
10. **Lát 9:** QC tổng thể và bàn giao M9.

Lý do đưa Settings trước Directory/Notifications: quyền Monitor hiện đã có backend nhưng Owner chưa tự thao tác được trong UI. Nếu làm Directory/Notifications trước mà quyền vẫn thủ công, vận hành vẫn nghẽn.

## 6. Phân công đề xuất

- **Đội Hanah:** code UI/backend theo lát cắt, viết kiểm thử, chụp QC, báo cáo bằng chứng.
- **Codex Coordinator:** rà soát độc lập từng lát, kiểm tra quyền/audit/API, không tự merge.
- **Hanah:** điều phối, nghiệm thu theo đặc tả, báo cáo kết quả thực tế và rủi ro cho anh Trần.
- **Anh Trần:** duyệt phạm vi giai đoạn, ma trận quyền, các quyết định còn mở, merge/deploy từng mốc.

Quy tắc giữ nguyên: roadmap/ADR đã chốt thì triển khai, chỉ hỏi khi mơ hồ; merge/deploy vẫn cần anh Trần duyệt.

## 7. Quyết định cần anh Trần chốt trước khi code

1. Tên và vị trí giai đoạn trung gian trong roadmap: có ghi là M8.5 hay chỉ là giai đoạn chuẩn hoá UI trước M9?
2. Departments làm đơn giản theo Agent Standard (9 phòng ban, chỉ tên/thành viên/trạng thái kích hoạt, không cây tổ chức/quyền phức tạp) có đúng ý anh không?
3. Ma trận quyền Owner/Admin/Participant/Viewer: Admin được cấp grant, quản trị token, xem audit tới mức nào?
4. Notifications chỉ trong ứng dụng hay cần thêm kênh ngoài như email/push ở giai đoạn này?
5. Search giai đoạn trung gian chỉ metadata/danh bạ/tài liệu, hay muốn nghiên cứu tìm nội dung tin nhắn ngay?
6. Presence hiển thị cho agent và con người tới mức nào để hữu ích mà không thành giám sát quá mức?
7. Profile giai đoạn trung gian chỉ khung/tùy chọn, còn mật khẩu/2FA/phiên để M9, có đúng ý anh không?

## 8. Ngoài phạm vi giai đoạn trung gian

- Đăng nhập SaaS hoàn chỉnh cho con người, đổi mật khẩu, 2FA, quản lý phiên: thuộc M9.
- Gửi tin/file từ Messages, tạo nhóm con người, mời/rời nhóm: thuộc M9.
- WebSocket/realtime, presence thời gian thực phức tạp, push notification: chưa đưa vào nếu chưa có quyết định riêng.
- Tìm kiếm toàn văn nội dung mã hoá: cần quyết định riêng về bảo mật/chỉ mục/audit.
- Adapter ngoài như A2A/Zalo/messenger: thuộc M10.
- Production/go-live: vẫn là phạm vi riêng, không suy ra từ việc UI trial hoàn thiện.

## 9. Tiêu chí nghiệm thu tổng thể giai đoạn trung gian

Giai đoạn trung gian chỉ coi là xong khi đồng thời đạt:

1. Shell đủ 6 menu, desktop đủ 3 cột, mobile mở được cột phải; không còn icon emoji/lạc hệ.
2. Mọi component chính dùng token toàn cục và component dùng chung; không inline style/giá trị thô ngoài token trong phần mới.
3. Messages/Monitor dùng chung component; nhãn lọc đúng Cá nhân/Trực tiếp/Nhóm; avatar nhóm xếp chồng.
4. Danh sách hội thoại ổn định, có preview/thời gian/chưa đọc khi backend có dữ liệu; chuyển màn không mất state.
5. Cột phải Thông tin/Tài liệu/Hoạt động dùng dữ liệu thật, lọc theo quyền, hàng hoạt động gọn kiểu SaaS.
6. Directory hiện dữ liệu thật cho phần đã triển khai; phần chưa có dữ liệu hiện trạng thái trống rõ ràng.
7. Notifications và chưa đọc đồng bộ, mở đúng thread/sự kiện và tôn trọng grant.
8. Settings cho Owner quản trị grant/role/token/audit trong phạm vi đã chốt; mọi thao tác nhạy cảm có audit.
9. Profile không giả lập bảo mật chưa có; phần thuộc M9 được ghi rõ.
10. Search/Presence không lộ dữ liệu ngoài quyền và không hiển thị trạng thái giả.
11. Ảnh chụp QC desktop/mobile đối chiếu được với wireframe, token và ảnh mẫu Monitor 1-1.
12. Báo cáo bàn giao M9 nêu rõ phần đã xong, phần còn thiếu, rủi ro và quyết định cần Owner duyệt.

## 10. Kết quả thực tế sau giai đoạn trung gian

Sau giai đoạn này, Relay sẽ có giao diện quản trị/giám sát đủ hình hài SaaS: vào một nơi thấy hội thoại, tài liệu, hoạt động, danh bạ, thông báo và quyền Monitor; Owner tự cấp/thu hồi quyền trong UI. M9 khi đó chỉ cần mở danh tính con người và khả năng gửi tin thật trên nền UI/component/quyền đã ổn định, thay vì vừa làm đăng nhập vừa sửa giao diện vừa bổ sung backend rời rạc.

## 11. Quyết định Owner đã duyệt 17/12/2026

- Tên chính thức: **M8.5 — UI Foundation & Backend Readiness**.
- Departments đơn giản theo Agent Standard.
- Admin quản lý grant Monitor/audit metadata trong phạm vi; Owner giữ quyền cao nhất.
- Notifications chỉ trong ứng dụng.
- Search chỉ metadata/danh bạ/tài liệu.
- Presence chỉ vận hành.
- Profile khung/tùy chọn; bảo mật thuộc M9.

## Amendment sau Codex review PR #26 (bắt buộc trước code)

- **Admin delegation:** ADR-0022 hiện chỉ cho Owner cấp viewer token/grant. M8.5 Admin cấp/thu hồi grant trong phạm vi chỉ được triển khai sau ADR amendment được Owner duyệt, nêu rõ phạm vi thread/department, không tự cấp cho mình, không mở rộng quyền, audit actor/delegator/reason/expiry và thu hồi dây chuyền khi Admin mất quyền. Chưa có ADR amendment thì Settings chỉ Owner dùng cho grant/token/role.
- **Phase tags:** `[M8.5]` login vẫn là token transition cho viewer/participant hiện hữu, hiển thị rõ chế độ chuyển tiếp; `[M9]` mới là SaaS login (password/2FA/session/reset). Không mô tả M8.5 login như SaaS hoàn chỉnh.
- **Activity semantics:** chỉ hiện sự kiện backend ghi nhận thật (message queued/claimed/acked/dead-letter, grant issued/revoked, asset attached/downloaded, viewer opened). ACK chỉ nghĩa recipient client xác nhận nhận/xử lý theo delivery contract, không suy diễn agent đã đọc hiểu, nhận việc, checkpoint hay hoàn thành nếu không có event riêng. Nhãn hiển thị là `<event> · <actor>` thuần Relay; không nhãn công việc tự do.
- **Preview/Search/Documents boundary:** preview tin nhắn, tìm nội dung và mở tài liệu là content access, chỉ khi participant hoặc Monitor grant hiệu lực; Search M8.5 chỉ metadata/directory/document metadata đã được phép thấy, không lộ snippet/file name của thread không có quyền. Documents list/download kiểm quyền từng asset/thread và audit download.
- **Departments:** nguồn chuẩn là Agent Standard 9 departments; seed idempotent theo mã chuẩn, trạng thái approved/activated tách khỏi agent appointment; membership là liên kết đơn giản, không tự sinh quyền chat/Monitor/admin.
- **Departments — nguồn chuẩn Agent Standard (D-05, 9 phòng ban):** `executive-management` Executive Management; `marketing-creative` Marketing & Creative; `technology-automation` Technology & Automation; `finance-accounting` Finance & Accounting; `sales-customer-service` Sales & Customer Service; `operations-supply-chain` Operations & Supply Chain; `research-business-intelligence` Research & Business Intelligence; `hr-administration` HR & Administration; `infrastructure-data-management` Infrastructure & Data Management. Seed idempotent theo mã chuẩn (chạy lại không tạo trùng, không ghi đè trạng thái kích hoạt/thành viên đã sửa); trạng thái cơ cấu approved tách khỏi activated và agent appointment; phòng ban là thuộc tính của vị trí, membership chỉ để lọc/hiển thị, không tự sinh quyền chat/Monitor/admin.
- **Slice order:** Slice 0 contract first (API/permission matrix/event taxonomy/content boundary/ADR amendment) trước mọi UI slice; sau đó tokens/components, shell/list state, right rail, Settings, Directory, Notifications, Profile frame, Search metadata/Presence, QC.
