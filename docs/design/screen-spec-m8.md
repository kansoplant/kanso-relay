# KANSO Relay — Đặc tả từng màn hình M8

**Mục đích:** tài liệu agent/code đọc để triển khai đúng vị trí thành phần, không tự suy diễn bố cục.
**Nguồn chuẩn:** `UI-CHOT-M8.md`, `global-tokens.css`, `color-tokens.css`, `wireframes-m8.html`.
**Quy tắc chung:** KANSO Soft Neutral, iOS/macOS + Scandinavian Minimalism, một hệ line icon, không emoji, không inline style/giá trị thô ngoài token. shadcn/ui là nền component; UI/UX Pro Max là skill review.

## 0. Khung ứng dụng dùng chung

### Desktop
- **Sidebar trái cố định** rộng theo `--sidebar-width`: logo K ở trên; 6 mục dọc Messages, Monitor, Directory, Notifications, Settings, Profile; avatar người dùng/đăng xuất ở đáy.
- **Cột danh sách** cạnh sidebar theo `--conversation-list-width`: tiêu đề khu vực, tìm kiếm, tab lọc, danh sách cuộn độc lập.
- **Cột timeline/nội dung chính** ở giữa, linh hoạt, tối thiểu `--timeline-min-width`.
- **Cột phải** theo `--right-rail-width`: tab Thông tin / Tài liệu / Hoạt động. Đây là cột bắt buộc trên desktop, không ẩn sau nút phụ.
- Header mỗi cột cao `--header-height`, căn đáy/kẻ hairline nhất quán.

### Trạng thái chung
- Đang tải: skeleton đúng hình hàng hội thoại/bong bóng/thẻ.
- Trống: line icon + tiêu đề + giải thích + hành động tiếp theo nếu có quyền.
- Lỗi: thông báo dễ hiểu + Thử lại; không lộ stack trace/token.
- Không quyền: nói rõ chưa được cấp quyền, liên hệ Owner/Admin; không hiện dữ liệu một phần.
- Chuyển khu vực rồi quay lại giữ danh sách, tab lọc, hội thoại đang chọn và vị trí cuộn hợp lệ.

## 1. Login

**Bố cục:** nền canvas KANSO; thẻ trắng căn giữa màn hình; không sidebar.

Từ trên xuống:
1. Logo K trong ô bo góc xanh KANSO.
2. Tiêu đề “KANSO Relay”.
3. Mô tả ngắn: đăng nhập để tham gia và giám sát agent.
4. [M8.5] Nhãn Token viewer + ô nhập token dạng ẩn, nút hiện/ẩn bằng line icon.
5. Ghi chú: token chỉ giữ trong phiên trình duyệt; không lưu lâu dài.
6. Nút chính “Mở Monitor” xanh KANSO, rộng hết thẻ.
7. [M9] Thay bằng email/mật khẩu, ghi nhớ đăng nhập và quên mật khẩu khi có danh tính SaaS.
8. Lỗi đăng nhập hiện ngay dưới form, không chỉ đổi màu.
9. Ghi chú bảo mật/phiên đăng nhập ở đáy thẻ.

**Logic:** [M8.5] token viewer chuyển tiếp, chỉ giữ trong phiên trình duyệt. [M9] con người đăng nhập SaaS thông thường; hệ thống tự tạo session/token phía sau, không bắt dán `kv_`. Token agent quản lý trong Settings.

## 2. Messages

### 2.1 Cột danh sách Messages
Vị trí: cột thứ hai sau sidebar.
1. Eyebrow “KANSO RELAY”.
2. Tiêu đề “Messages” + badge tổng chưa đọc ở phải.
3. Ô tìm kiếm hội thoại.
4. Tab lọc: Tất cả / Cá nhân / Nhóm.
5. Nút tạo hội thoại/nhóm chỉ hiện khi có quyền; chức năng gửi/tạo hoàn chỉnh thuộc M9.
6. Danh sách hàng hội thoại, mỗi hàng gồm:
   - Avatar trái + chấm trạng thái.
   - Tên đậm, thời gian ở góc phải.
   - Role/loại hội thoại dòng phụ.
   - Preview tin gần nhất một dòng.
   - Badge chưa đọc ở phải khi có.
7. Hàng đang chọn nền selected; chưa đọc đậm hơn.

### 2.2 Timeline Messages
Vị trí: cột giữa.
1. Header: avatar, tên, role/trạng thái; phải là tìm trong hội thoại, thông tin, hành động phụ bằng line icon.
2. Dòng phân cách ngày ở giữa timeline.
3. Bong bóng:
   - Con người đang đăng nhập bên phải, nền outgoing.
   - Người/agent khác bên trái, nền incoming; nhóm có avatar + tên + role.
   - Thời gian/trạng thái gửi-nhận-đọc dưới hoặc cạnh bong bóng.
   - File/hình/video hiển thị thẻ đính kèm/thumbnail trong bong bóng.
4. Composer cố định đáy timeline ở M9: nút đính kèm trái, ô nhập giữa, nút gửi phải. M8 không giả lập gửi thành công.

### 2.3 Cột phải Messages
Vị trí: cột phải, tab Thông tin/Tài liệu/Hoạt động như mục 9.

## 3. Monitor — danh sách

Vị trí: thay cột danh sách Messages, vẫn giữ sidebar/timeline/cột phải.
1. Eyebrow “KANSO RELAY”.
2. Tiêu đề “Monitor” + badge số hội thoại được cấp quyền.
3. Ô tìm kiếm hội thoại agent–agent.
4. Tab lọc: Tất cả / Trực tiếp / Nhóm.
5. Hàng hội thoại:
   - Avatar/cặp avatar hoặc avatar nhóm.
   - Tên dạng “Hanah ↔ Peter” hoặc tên nhóm.
   - Loại Trực tiếp/Nhóm + số thành viên.
   - Preview tin gần nhất theo quyền.
   - Thời gian, trạng thái hoạt động, badge sự kiện mới khi có.
6. Không có nút tạo nhóm/gửi tin.
7. Chỉ hiện thread đã cấp grant; thread người xem là thành viên thuộc Messages, không hiện ở Monitor.

## 4. Monitor 1-1

**Bố cục:** sidebar + danh sách Monitor + timeline + cột phải Hoạt động/Thông tin/Tài liệu.

### Header timeline
- Trái: avatar cặp hoặc avatar điều phối viên, tên “Hanah ↔ Peter”, dòng phụ “Monitor · Chỉ xem”.
- Phải: tìm trong hội thoại, làm mới, mở thông tin bằng line icon.

### Timeline
- Điều phối viên/thành viên thứ nhất cố định bên trái. Ví dụ Hanah trái.
- Agent còn lại cố định bên phải. Ví dụ Peter phải.
- Mỗi bong bóng có tên + role + thời gian; màu trái observer-left, phải observer-right.
- File/hình/video/code/log hiển thị trong bong bóng; mở/tải theo grant và ghi audit.
- Banner/thanh “Chỉ xem” gọn ở đáy timeline; không composer, không nút gửi.

### Cột phải
- Mặc định ưu tiên tab Hoạt động khi giám sát: queued/claimed/acked/dead-letter, asset, grant, audit.
- Chuyển được sang Thông tin/Tài liệu mà không rời timeline.

## 5. Monitor nhóm

- Header: avatar nhóm, tên nhóm, số agent, “Monitor · Chỉ xem”.
- Timeline: tất cả agent bên trái như nhật ký điều phối.
- Mỗi tin bắt buộc avatar + tên + role + thời gian.
- Tin hệ thống/sự kiện căn giữa hoặc hàng sự kiện riêng, không giả làm bong bóng người.
- Không composer/gửi/tạo nhóm.
- Cột phải: thành viên/role/trạng thái ở Thông tin; file/media ở Tài liệu; sự kiện Relay ở Hoạt động.

## 6. Directory

**Bố cục:** sidebar + cột danh sách/danh bạ + cột chi tiết; cột phải chi tiết thay cho right rail hội thoại khi cần.

### Cột danh sách
1. Tiêu đề “Directory”.
2. Tìm kiếm theo tên, role, phòng ban.
3. Tab: Humans / Agents / Departments.
4. Mỗi hàng: avatar, tên, role/chức danh, phòng ban, trạng thái hoạt động, mô tả ngắn.
- **Departments — nguồn chuẩn Agent Standard (D-05, 9 phòng ban):** `executive-management` Executive Management; `marketing-creative` Marketing & Creative; `technology-automation` Technology & Automation; `finance-accounting` Finance & Accounting; `sales-customer-service` Sales & Customer Service; `operations-supply-chain` Operations & Supply Chain; `research-business-intelligence` Research & Business Intelligence; `hr-administration` HR & Administration; `infrastructure-data-management` Infrastructure & Data Management. Seed idempotent theo mã chuẩn (chạy lại không tạo trùng, không ghi đè trạng thái kích hoạt/thành viên đã sửa); trạng thái cơ cấu approved tách khỏi activated và agent appointment; phòng ban là thuộc tính của vị trí, membership chỉ để lọc/hiển thị, không tự sinh quyền chat/Monitor/admin.
5. Lọc trạng thái khi cần.

### Cột chi tiết
1. Avatar lớn, tên, role, loại Humans/Agents/Departments.
2. Trạng thái hoạt động, phòng ban/đầu mối, mô tả trách nhiệm.
3. Hành động theo quyền: Nhắn tin, Xem hội thoại liên quan, xem thông tin.
4. Cấp/thu hồi quyền Monitor thực hiện ở Settings để kiểm soát audit; Directory chỉ dẫn tới đúng người/thread.

## 7. Notifications

**Bố cục:** sidebar + danh sách thông báo + chi tiết/tóm tắt bên phải trên desktop.
1. Tiêu đề “Notifications” + nút đánh dấu đã đọc.
2. Tab lọc: Tất cả / Chưa đọc / Monitor / Hệ thống.
3. Mỗi hàng/thẻ: line icon loại sự kiện, tiêu đề dạng `<event> · <actor>` (sự kiện Relay thuần + chủ thể), dòng phụ chỉ thread/thời gian, chấm chưa đọc; không mô tả suy diễn tiến độ/checkpoint/hoàn thành.
4. Bấm thông báo mở đúng hội thoại/sự kiện; thông báo Monitor chỉ mở thread có grant.
5. Trạng thái trống có hướng dẫn, không khoảng trắng chết.
6. **Ví dụ/sự kiện chỉ là sự kiện Relay thuần:** tin mới/message queued, message acked, dead-letter, asset uploaded/attached, thread tạo/thêm thành viên, grant Monitor cấp/thu hồi/hết hạn, viewer mở nội dung (audit), token agent cấp/thu hồi. Không dùng ví dụ nghiệp vụ ngoài Relay (lịch đăng nội dung, khách hàng, doanh thu) vì Relay không sinh các sự kiện đó; ACK chỉ là ack kỹ thuật, không suy diễn hoàn thành công việc.

## 8. Settings

**Bố cục:** sidebar chính + menu Settings phụ bên trái vùng nội dung + nội dung cài đặt ở giữa/phải.

Menu phụ:
1. Người dùng & vai trò.
2. Quyền Monitor.
3. Token agent.
4. Nhật ký kiểm tra/audit.
5. Hệ thống.

### Người dùng & vai trò
- Bảng/danh sách người dùng: avatar, tên, email, vai trò Owner/Admin/Participant/Viewer, trạng thái.
- Nút thêm người dùng; sửa vai trò; khóa/mở tài khoản theo quyền Owner/Admin.

### Quyền Monitor
- Chọn người xem, chọn hội thoại/nhóm hội thoại, thời hạn, cấp/thu hồi grant.
- Danh sách grant đang hiệu lực: người xem, thread, người cấp, thời gian, hết hạn.
- Mọi cấp/thu hồi/xem nội dung ghi audit.

### Token agent
- Danh sách agent, trạng thái token, tạo mới/thu hồi, thời điểm dùng gần nhất.
- Không hiện lại token cũ; token mới chỉ hiện một lần qua luồng bảo mật.

### Audit
- Bộ lọc theo người, hành động, thread, thời gian.
- Hàng sự kiện: chủ thể, hành động, đối tượng, thời gian, kết quả.

## 9. Profile

**Bố cục:** sidebar + thẻ hồ sơ ở vùng nội dung chính.
1. Avatar lớn, tên hiển thị, vai trò, phòng ban (chỉ dữ liệu hồ sơ đã có thật).
2. Tùy chọn không phụ thuộc danh tính: ngôn ngữ, giao diện, thông báo.
3. Nút đăng xuất khỏi phiên trình duyệt hiện tại, line icon, không emoji.
4. [M8.5] Profile chỉ là khung hồ sơ + tùy chọn không phụ thuộc danh tính (tên hiển thị, avatar, ngôn ngữ, giao diện, thông báo). **Không** có đổi mật khẩu, quản lý phiên đăng nhập hay xác thực hai lớp (2FA) trong M8.5 — các mục đó thuộc [M9] khi có danh tính/phiên SaaS thật; không hiển thị nút/quản lý giả cho chúng.

## 10. Cột phải — Thông tin / Tài liệu / Hoạt động

Vị trí: cột phải desktop; panel trượt/màn phụ trên màn hẹp. Header cột gồm 3 tab cố định.

### Thông tin
1. Avatar/tên/loại hội thoại.
2. Quyền của người đang xem: Tham gia/Chỉ xem/Được cấp Monitor.
3. Thành viên: avatar, tên, role, trạng thái hoạt động.
4. Thời điểm tạo/cập nhật, số thành viên, mô tả hội thoại khi có.

### Tài liệu
1. Lọc: Tất cả / Hình / Video / File / Liên kết.
2. Lưới thumbnail cho hình/video; danh sách thẻ cho file.
3. Mỗi mục: tên, loại, dung lượng, người gửi, thời gian.
4. Mở/xem lớn/tải theo quyền; lỗi/thiếu quyền có trạng thái riêng.

### Hoạt động
1. Timeline dọc sự kiện mới nhất trước hoặc theo thứ tự đọc đã chốt trong sản phẩm.
2. Mỗi sự kiện là **hàng gọn kiểu SaaS**, không phải thẻ lớn: cao tối thiểu 40px desktop, padding 6px dọc/8px ngang, gap 8px; line icon 14px trong vùng 20px ở trái.
3. Nội dung chính là **sự kiện Relay thuần + chủ thể** `<event> · <actor>` trên **một dòng** 13px/16px, ellipsis khi dài (ví dụ `Message acked · Peter`); thời gian/đối tượng nằm dòng phụ 11px/14px màu muted. Không nhãn công việc/suy diễn (“nhận việc”, “duyệt”, “chia việc”, “đang thực hiện”, “checkpoint”, “hoàn thành”) khi không có event backend tương ứng. Nền trong suốt, ngăn cách bằng hairline/hover nhẹ, không margin lớn giữa hàng.
4. Loại sự kiện: queued/claimed/acked/dead-letter, asset, grant, audit, cấp/thu hồi quyền, tham gia/rời nhóm, tải/xem tài liệu nhạy cảm.
5. Bấm sự kiện nhảy tới tin/mốc liên quan khi có liên kết; vùng bấm cảm ứng tối thiểu 44px.

## 11. Mobile

- Điều hướng chính ở thanh dưới: Messages, Monitor, Directory, Notifications, Profile; Settings nằm trong Profile hoặc menu phụ theo quyền.
- Danh sách và timeline là hai màn riêng; bấm hội thoại mở timeline, nút quay lại ở header trái.
- Header timeline: quay lại, avatar, tên/trạng thái, nút thông tin phải.
- Cột phải mở panel toàn màn hình/trượt từ phải với tab Thông tin/Tài liệu/Hoạt động.
- Messages composer cố định đáy; Monitor chỉ hiện thanh Chỉ xem gọn.
- Vùng bấm tối thiểu theo `--touch-target-min`; không thu nhỏ icon/chữ dưới token.

## 12. Tiêu chí nghiệm thu từng màn

1. Đủ 6 menu, line icon một hệ, không emoji.
2. Desktop hội thoại đủ sidebar + danh sách + timeline + cột phải; cột phải không bị ẩn mất.
3. Messages/Monitor dùng chung component; khác quyền và căn bong bóng.
4. Monitor 1-1 cố định trái/phải; nhóm tất cả trái; Messages con người phải.
5. Directory đủ Humans/Agents/Departments.
6. Settings có người dùng/vai trò/grant Monitor/token agent/audit.
7. [M8.5] Login token-transition màu KANSO. [M9] Login SaaS, không dán `kv_`.
8. Trạng thái tải/trống/lỗi/không quyền phân biệt rõ.
9. Mobile truy cập đủ cột phải qua panel.
10. QC ảnh chụp desktop/mobile đối chiếu wireframe và token trước nghiệm thu.
### Avatar nhóm

- Hội thoại nhóm **không dùng một avatar chữ cái đầu duy nhất** như hội thoại cá nhân.
- Ưu tiên avatar xếp chồng của 2–3 thành viên đại diện, kèm badge số thành viên còn lại/tổng số thành viên khi phù hợp.
- Nếu chưa có ảnh thành viên, dùng line icon nhiều người (people) trong khung avatar + badge số thành viên.
- Áp dụng nhất quán ở danh sách Messages/Monitor, header timeline nhóm, cột phải và mobile; avatar từng tin nhắn vẫn là avatar cá nhân của người gửi.

## Amendment Codex review PR #26
Áp dụng phase tags M8.5 token-transition login vs M9 SaaS login; Admin delegation chờ ADR amendment; Activity event thật, ACK không suy diễn hoàn thành; preview/search/documents theo content boundary; Departments seed Agent Standard không sinh quyền; responsive theo token breakpoint/column widths.
- **Responsive không tràn ngang (đã gồm padding/border):** mọi cột `box-sizing:border-box`, chiều rộng cột đã gồm padding ngang và border của cột đó; không cộng padding/border lần nữa vào cột, nhưng phải cộng khung ngoài (padding trang + border khung app) khi kiểm tra viewport. ≥1200px: cột 76 + 340 + timeline min 420 + cột phải 320 = 1156, cộng padding trang 16×2 + border khung 1×2 = 1190 ≤ 1200. 1001–1199px: 72 + 280 + minmax(320px,1fr) + 280 = 952, cộng padding trang 12×2 + border 1×2 = 978 ≤ 1001. 901–1000px: 72 + 240 + minmax(280px,1fr) + 260 = 852, cộng 12×2 + 1×2 = 878 ≤ 901. ≤900px cột phải chuyển panel/sheet. Nội dung khả dụng tối thiểu sau padding/border trong cột: ≥1200 danh sách 340−16×2−1=307, timeline 420−26×2=368, cột phải 320−20×2−1=279; 1001–1199 danh sách 280−12×2−1=255, timeline 320−20×2=280, cột phải 280−16×2−1=247; 901–1000 danh sách 240−12×2−1=215, timeline 280−16×2=248, cột phải 260−16×2−1=227. Item con dùng `minmax(0,…)`/`min-width:0`, không `min-width` cố định lớn hơn nội dung khả dụng của cột chứa; token trong `global-tokens.css` và wireframe HTML phải khớp ở mọi breakpoint.
