# KANSO Relay — Wireframes M8 (bản Markdown cho AI agent)

**Mục đích:** mô tả đủ chi tiết để AI agent/code agent triển khai đúng bố cục mà không phải suy diễn từ HTML.
**File trực quan đi kèm:** `wireframes-m8.html`
**Nguồn chuẩn cao hơn:** `UI-CHOT-M8.md`, `global-tokens.css`, `color-tokens.css`. Nếu file này mâu thuẫn với ba nguồn trên, ưu tiên `UI-CHOT-M8.md` và token.

## 0. Quy tắc không được vi phạm

1. Desktop màn hội thoại luôn có **sidebar + danh sách hội thoại + timeline + cột phải**. Nói “3 cột” trong spec nghĩa là 3 cột nội dung sau sidebar: **danh sách / timeline / cột phải**.
2. Cột phải bắt buộc có 3 tab: **Thông tin / Tài liệu / Hoạt động**. Không được ẩn mất ở desktop. Màn hẹp chuyển thành panel trượt, sheet hoặc màn phụ; vẫn truy cập đủ 3 tab.
3. Menu chính đúng 6 mục: **Messages, Monitor, Directory, Notifications, Settings, Profile**. Không tách Groups thành mục sidebar.
4. Một hệ **line icon** nét mảnh. Không emoji, không icon màu lạc hệ.
5. Màu KANSO Soft Neutral; typography/spacing/radius/shadow/icon/motion theo `global-tokens.css`. Không inline style/giá trị thô ngoài token trong code sản phẩm.
6. Messages và Monitor dùng chung component: app shell, sidebar, conversation list, timeline, message bubble, attachment, right rail, avatar, button, input, filter tabs, trạng thái trống/lỗi/tải.
7. Monitor là **read-only tuyệt đối** đối với người giám sát: không composer hoạt động, không gửi tin, không tạo nhóm, không sửa/xóa tin. Chỉ hiện thread đã được cấp grant.
8. Messages composer hoàn chỉnh thuộc M9. Ở M8 không giả lập gửi thành công.
9. [M8.5] Đăng nhập chuyển tiếp bằng token viewer `kv_` được cấp, chỉ giữ trong phiên trình duyệt. [M9] Đăng nhập SaaS cho con người; hệ thống tự tạo session/token phía sau. Token agent quản lý trong Settings.
10. Không hiển thị token, secret, stack trace hoặc nội dung ngoài quyền trong UI/audit.

## 1. App shell và breakpoint

### 1.1 Desktop rộng — từ 1200px

```text
┌──────────┬──────────────────┬──────────────────────────────┬──────────────────┐
│ Sidebar  │ Danh sách        │ Timeline                     │ Cột phải         │
│ 76px     │ 340px            │ min 420px, co giãn           │ 320px            │
│          │                  │                              │ Thông tin        │
│ Messages │ Tìm kiếm         │ Header hội thoại             │ Tài liệu         │
│ Monitor  │ Filter tabs      │ Tin nhắn / file / media      │ Hoạt động        │
│ Directory│ Hội thoại...     │ Composer hoặc read-only bar  │                  │
│ ...      │                  │                              │                  │
└──────────┴──────────────────┴──────────────────────────────┴──────────────────┘
```

- Sidebar: logo Relay, 6 mục line icon + nhãn, avatar/Profile hoặc đăng xuất ở cuối theo spec.
- Danh sách và timeline cuộn độc lập. Cột phải cuộn độc lập.
- Timeline không bị cột phải che; cột phải không phải overlay ở desktop.

### 1.2 Desktop vừa — 1001–1199px

- Sidebar 72px; danh sách 280px; timeline tối thiểu 340px; cột phải 280px (tổng tối thiểu 972px, vừa khung 1001px).
- Vẫn hiện đủ sidebar + 3 cột nội dung.
- Rút ngắn preview/metadata trước khi thu hẹp cột phải dưới mức đọc được.

### 1.3 Desktop hẹp/tablet ngang — 901–1000px

- Sidebar 72px; danh sách 240px; timeline tối thiểu 300px; cột phải 260px (tổng tối thiểu 872px, vừa khung 901px).
- Mọi cột/item con dùng `minmax(0,…)`/`min-width:0`; không `min-width` cố định lớn hơn cột chứa (ví dụ cột phải 260px không được chứa item `min-width:280px`), tránh tràn ngang ở mọi breakpoint.
- Vẫn hiện đủ 3 cột nội dung.
- Tab cột phải giữ đủ nhãn Thông tin/Tài liệu/Hoạt động; giảm padding/gap bằng token, không cắt nhãn thành ký hiệu khó hiểu.

### 1.4 Màn hẹp — tối đa 900px

- Sản phẩm thật: danh sách và timeline chuyển màn; cột phải mở dạng panel trượt/sheet từ nút thông tin ở header.
- Wireframe tĩnh HTML: cột phải xếp dưới timeline để người duyệt vẫn nhìn thấy, **không `display:none`**.
- Điều hướng chính thu gọn; mọi mục vẫn truy cập được, không mất Directory/Notifications/Settings/Profile.
- Không để nội dung tràn ngang; bong bóng tối đa khoảng 86% chiều rộng timeline mobile.

## 2. Cột phải — nội dung để nắm bắt và đọc nhanh

Cột phải không chỉ là trang trí. Nó là **bảng tóm tắt ngữ cảnh** giúp Owner/người giám sát hiểu hội thoại mà không phải cuộn toàn bộ timeline.

### 2.1 Cấu trúc cố định

```text
┌──────────────────────────────┐
│ Thông tin | Tài liệu | Hoạt động │
├──────────────────────────────┤
│ Nội dung tab đang chọn       │
│                              │
│ Tóm tắt nhanh luôn dễ thấy:  │
│ - Thành viên + role + trạng thái │
│ - Tài liệu/media/link gần đây │
│ - Hoạt động/audit gần đây    │
│                              │
│ Quyền của bạn / grant        │
└──────────────────────────────┘
```

Trong wireframe, mỗi cột phải thể hiện đồng thời ba nhóm tóm tắt để duyệt bố cục. Trong sản phẩm thật, tab quyết định nhóm được mở rộng; hai nhóm còn lại có thể hiện dạng tóm tắt ngắn hoặc truy cập bằng tab, nhưng không được bỏ mất dữ liệu.

### 2.2 Tab Thông tin

Hiển thị theo thứ tự ưu tiên:

1. **Thành viên:** avatar, tên, role/chức danh, loại đối tượng (Owner/Admin/Participant/Viewer/Agent), trạng thái hoạt động.
2. **Trạng thái:** đang hoạt động, đang xử lý, chờ, ngoại tuyến; thời điểm hoạt động gần nhất nếu có.
3. **Loại hội thoại:** Messages cá nhân/nhóm hoặc Monitor trực tiếp/nhóm; số thành viên.
4. **Quyền của người đang xem:** thành viên, chỉ xem, được cấp bởi ai, grant còn hiệu lực/hết hạn khi dữ liệu có sẵn.
5. **Mốc quan trọng:** tạo hội thoại, cập nhật gần nhất, sự kiện Relay gần nhất nếu liên quan.
6. Hành động theo quyền: mở Directory profile, quản lý grant trong Settings. Không cấp quyền ngay trong cột phải nếu chưa có kiểm soát audit đầy đủ.

Không hiển thị token agent, token viewer, secret hoặc định danh nhạy cảm không cần cho việc đọc.

### 2.3 Tab Tài liệu

Hiển thị toàn bộ tài sản đã trao đổi trong hội thoại, nhóm/lọc được theo:

- **File:** PDF, tài liệu, bảng tính, file nén, file khác.
- **Media:** hình, video, âm thanh; có thumbnail/preview khi phù hợp.
- **Liên kết:** URL, PR, tài liệu nội bộ, lịch, trang tham chiếu.

Mỗi mục gồm: line icon/thumbnail, tên, loại, dung lượng hoặc thời lượng/kích thước, người gửi, thời gian gửi, trạng thái mở/tải. Bấm mở xem lớn/tải xuống theo quyền.

Trạng thái riêng: đang tải, lỗi tải, file hết hạn, không còn quyền, chưa có tài liệu. Monitor chỉ mở/tải tài sản thuộc thread được cấp grant; lượt xem/tải nhạy cảm ghi audit theo chính sách.

### 2.4 Tab Hoạt động

Timeline sự kiện ngắn, đọc như nhật ký vận hành:

- Chỉ sự kiện Relay thật: tin nhắn queued/claimed/acked/dead-letter, asset uploaded/attached/downloaded, grant issued/revoked, viewer access audit, thread/member thay đổi.
- Tham gia/rời nhóm, đổi role khi có dữ liệu.
- Cấp/thu hồi quyền Monitor, Owner/Admin mở Monitor, tải tài liệu nhạy cảm.
- Mỗi sự kiện: line icon, nhãn `<event> · <actor>` thuần Relay (ví dụ `Message acked · Peter`, `Monitor grant issued · Owner`), thời gian, đối tượng. Nhãn Hoạt động là **sự kiện Relay thuần + chủ thể** theo dạng `<event> · <actor>` (ví dụ `Message acked · Peter`, `Asset attached · Peter`, `Monitor grant issued · Owner`, `Viewer access audited · Owner`); dòng phụ chỉ thời gian/đối tượng. Không dùng nhãn công việc/suy diễn như “nhận việc”, “duyệt kết quả”, “chia việc”, “đang dựng”, “chốt đặc tả”, “đang thực hiện”, “checkpoint” hay “hoàn thành” khi backend không có event tương ứng.
- Audit chỉ hiện metadata cần thiết; không hiện token, secret, stack trace hoặc nội dung ngoài grant.
- Sự kiện mới nhất ở trên hoặc theo thứ tự thời gian nhất quán với timeline; phải ghi rõ nếu sắp xếp ngược.

### 2.5 Tóm tắt nhanh nên luôn thấy

Để đọc nhanh, cột phải nên ưu tiên 5 tín hiệu:

1. Ai đang tham gia và role của họ.
2. Ai đang hoạt động/đang xử lý/chờ.
3. File/media/link gần nhất.
4. Sự kiện Relay gần nhất.
5. Quyền xem hiện tại và audit gần nhất.

## 3. Component dùng chung

### 3.1 Sidebar

- Logo Relay ở đầu.
- 6 mục: Messages, Monitor, Directory, Notifications, Settings, Profile.
- Mục chọn: nền `--bg-selected`, icon/chữ xanh KANSO. Mục thường: xám-xanh.
- Badge chưa đọc/thông báo dùng một kiểu badge nhỏ.
- Avatar người dùng ở cuối; đăng xuất trong Profile hoặc cuối sidebar, dùng line icon.
- Tooltip/aria-label khi thu gọn.

### 3.2 Danh sách hội thoại

- Eyebrow `KANSO RELAY`, tiêu đề khu vực, tìm kiếm, filter tabs.
- Messages filter: Tất cả / Cá nhân / Nhóm.
- Monitor filter: Tất cả / Trực tiếp / Nhóm.
- Mỗi hàng: avatar, tên, role/loại hội thoại, preview một dòng, thời gian, badge chưa đọc, chấm trạng thái.
- Hàng chọn dùng nền selected; hover/focus nhẹ; chưa đọc phân biệt bằng độ đậm/badge.
- Danh sách ổn định khi chuyển khu vực rồi quay lại; giữ filter và hội thoại đang chọn hợp lệ.
- Monitor chỉ hiện thread đã cấp grant; không hiện thread người xem là thành viên trong Monitor.

### 3.3 Timeline và bong bóng

- Header: avatar, tên, role/trạng thái, nút thông tin mở cột phải trên màn hẹp, hành động phụ bằng line icon.
- Bong bóng: tên người gửi, role khi cần, thời gian, nội dung, link/code/attachment, trạng thái gửi/nhận/đọc khi có dữ liệu.
- Tin liên tiếp cùng người gửi gom metadata, không lặp avatar/tên thừa.
- Code/log cuộn ngang khi dài, không phá layout.
- **Messages:** người đăng nhập bên phải; người/agent còn lại bên trái.
- **Monitor 1-1:** điều phối viên/thành viên thứ nhất cố định trái; agent còn lại cố định phải.
- **Monitor nhóm:** tất cả agent bên trái; mỗi tin có avatar + tên + role.

### 3.4 Attachment

- Thẻ file: line icon/thumbnail, tên, loại, dung lượng, trạng thái.
- Hình/video có preview; bấm mở lớn/tải theo quyền.
- Lỗi/quá hạn/không còn quyền/đang tải có trạng thái riêng.
- Cột Tài liệu dùng cùng dữ liệu attachment dạng danh sách gọn.

### 3.5 Button, input, tabs, trạng thái

- Button chính xanh KANSO; phụ trắng/sidebar viền nhẹ; nguy hiểm dùng semantic danger.
- Input/search/composer cùng nền, viền, radius, focus xanh KANSO; lỗi hiện bằng chữ.
- Filter tabs dùng chung cho Messages, Monitor, Directory, cột phải.
- Đang tải/trống/lỗi/không có quyền phải phân biệt rõ; trạng thái trống có icon, tiêu đề, giải thích và hành động tiếp theo nếu có quyền.

## 4. Wireframe từng màn hình

### Màn 1 — Login

```text
┌──────────────────────────────────────────────┐
│                 [Logo K]                     │
│               KANSO Relay                    │
│     [M8.5] Token viewer để giám sát agent     │
│     Token viewer                             │
│     [ owner@kansoplant.vn                  ] │
│     kv_••••••••••                           │
│     [ ••••••••••                           ] │
│     [ Mở Monitor                           ] │
│     Chỉ giữ trong phiên trình duyệt        │
└──────────────────────────────────────────────┘
```

- Nền canvas/sidebar KANSO, thẻ trắng, nút chính xanh KANSO.
- Không ô dán `kv_`; session/token tạo phía sau.
- Lỗi đăng nhập hiện rõ, không lộ thông tin tài khoản.

### Màn 2 — Messages, danh sách

```text
Sidebar | Messages list       | Empty timeline       | Cột phải
        | Search + filters    | Chọn một hội thoại   | Thành viên
        | Hanah ... badge 2   |                      | Tài liệu gần đây
        | Peter ...           |                      | Hoạt động gần đây
        | Nhóm điều phối ...  |                      | Quyền thành viên
```

- Ngay cả khi chưa chọn hội thoại, desktop vẫn giữ khung 3 cột; cột phải hiện tóm tắt hội thoại đang highlight hoặc hướng dẫn chọn hội thoại.
- Không để màn danh sách trông như chỉ có 2 cột.

### Màn 3 — Messages, chi tiết

```text
Sidebar | Messages list | Timeline Hanah          | Cột phải
        | Hanah (chọn)  | Hanah trái              | Thông tin đang chọn
        | Peter         | Owner phải              | Hanah + Owner, role/status
        | Nhóm          | Composer M9             | File/link gần đây
        |               |                         | Hoạt động Relay
```

- Người đăng nhập bên phải, agent bên trái.
- Composer gồm đính kèm, ô nhập, gửi; hoàn chỉnh ở M9.

### Màn 4 — Monitor, danh sách

```text
Sidebar | Monitor list        | Empty timeline       | Cột phải
        | Tất cả / Trực tiếp / Nhóm | Chọn để giám sát     | Thành viên thread highlight
        | Hanah ↔ Peter       | Chỉ xem              | Tài liệu gần đây
        | Hanah ↔ Codex       |                      | Hoạt động/audit
        | Nhóm agent          |                      | Grant đang hiệu lực
```

- Chỉ thread agent–agent đã cấp quyền.
- Không nút tạo nhóm/gửi tin.

### Màn 5 — Monitor 1-1

```text
Sidebar | Monitor list | Hanah ↔ Peter timeline | Cột phải
        | Hanah↔Peter  | Hanah cố định trái     | Hoạt động đang chọn
        | Hanah↔Codex  | Peter cố định phải     | Hanah/Peter role/status
        | Nhóm agent   | Read-only bar gọn      | File/media/link
        |              |                        | Queued → claimed → acked/audit
```

- Trái/phải cố định theo hội thoại, không đổi theo người đăng nhập.
- Read-only bar gọn, không giả dạng composer.

### Màn 6 — Monitor nhóm

```text
Sidebar | Monitor list | Nhóm điều phối timeline | Cột phải
        | ...          | Hanah trái + role       | Thông tin đang chọn
        |              | Ethan trái + role       | 4 thành viên + trạng thái
        |              | Peter trái + role       | Video/file/link gần đây
        |              | Tony trái + role        | Hoạt động Relay
```

- Tất cả agent bên trái, đọc như nhật ký điều phối.
- Cột phải liệt kê đủ thành viên, không chỉ hai người đầu.

### Màn 7 — Directory

```text
Sidebar | Directory
        | Search
        | Humans | Agents | Departments
        | [Avatar] Tên — Role — Phòng ban — Trạng thái
        | [Avatar] Tên — Role — Mô tả ngắn — Trạng thái
```

- Danh bạ con người, agent, phòng ban.
- Tìm theo tên/role/phòng ban; hiện trạng thái hoạt động.
- **Departments — nguồn chuẩn Agent Standard (D-05, 9 phòng ban):** `executive-management` Executive Management; `marketing-creative` Marketing & Creative; `technology-automation` Technology & Automation; `finance-accounting` Finance & Accounting; `sales-customer-service` Sales & Customer Service; `operations-supply-chain` Operations & Supply Chain; `research-business-intelligence` Research & Business Intelligence; `hr-administration` HR & Administration; `infrastructure-data-management` Infrastructure & Data Management. Seed idempotent theo mã chuẩn (chạy lại không tạo trùng, không ghi đè trạng thái kích hoạt/thành viên đã sửa); trạng thái cơ cấu approved tách khỏi activated và agent appointment; phòng ban là thuộc tính của vị trí, membership chỉ để lọc/hiển thị, không tự sinh quyền chat/Monitor/admin.
- Hành động theo quyền: mở Messages, xem thông tin. Quản trị grant/token nằm ở Settings.

### Màn 8 — Notifications

```text
Sidebar | Notifications
        | Tất cả | Chưa đọc | Monitor
        | [Icon] Message queued/acked/dead-letter — thread — thời gian
        | [Icon] Grant Monitor được cấp/thu hồi — thread — thời gian
```

- Phân biệt chưa đọc; không gây nhiễu; bấm mở đúng hội thoại/sự kiện theo quyền.
- Ví dụ thông báo chỉ dùng sự kiện Relay thuần (message queued/acked/dead-letter, asset, grant Monitor, audit viewer, token agent); không nhắc lịch/nội dung/khách hàng ngoài Relay. Thẻ thông báo theo dạng `<event> · <actor>`, dòng phụ chỉ thread/thời gian (ví dụ `Message acked · Codex Coordinator` — `Thread Hanah ↔ Codex`); không suy diễn checkpoint/tiến độ/hoàn thành từ ACK.

### Màn 9 — Settings

```text
Sidebar | Settings
        | Người dùng và vai trò
        | Quyền Monitor theo hội thoại + audit
        | Token agent
        | Nhật ký kiểm tra
```

- Owner/Admin thêm người dùng, gán Owner/Admin/Participant/Viewer.
- Cấp/thu hồi grant Monitor theo thread/nhóm thread; ghi audit.
- Token agent riêng trong Settings; không trộn với đăng nhập con người.

### Màn 10 — Profile

```text
Sidebar | Profile [M8.5]
        | Avatar — Tên hiển thị — Vai trò — Phòng ban
        | Tùy chọn ngôn ngữ / giao diện / thông báo
        | Đăng xuất khỏi phiên trình duyệt
```

- Tài khoản con người độc lập; Owner tách khỏi Hanah.
- [M8.5] Profile chỉ là khung hồ sơ + tùy chọn không phụ thuộc danh tính (tên hiển thị, avatar, ngôn ngữ, giao diện, thông báo). **Không** có đổi mật khẩu, quản lý phiên đăng nhập hay xác thực hai lớp (2FA) trong M8.5 — các mục đó thuộc [M9] khi có danh tính/phiên SaaS thật; không hiển thị nút/quản lý giả cho chúng.
- Không hiển thị token viewer như thông tin hồ sơ thường ngày.

### Màn 11 — Cột phải, ba tab

Ba cột mẫu đặt cạnh nhau để đối chiếu:

1. **Thông tin:** thành viên, role, trạng thái, quyền/grant.
2. **Tài liệu:** file, video, hình, liên kết; mở/tải theo quyền.
3. **Hoạt động:** chỉ sự kiện Relay thật: tin nhắn queued/claimed/acked/dead-letter, asset uploaded/attached/downloaded, grant issued/revoked, viewer access audit, thread/member thay đổi.
   - Hàng Hoạt động/Audit gọn kiểu SaaS: cao tối thiểu 40px, padding 6×8px, gap 8px, icon 14px; nội dung chính một dòng 13px ellipsis, thời gian/trạng thái phụ 11px muted; nền trong suốt + hairline, không thẻ xám lớn.

### Màn 12 — Mobile

```text
┌──────────────────────┐
│ ← Avatar Tên      ⓘ │
│ Monitor · Chỉ xem    │
│ Bong bóng trái       │
│          Bong bóng phải │
│ Read-only bar        │
│ Messages Monitor ... │
└──────────────────────┘
```

- Danh sách/timeline chuyển màn.
- Nút thông tin mở cột phải dạng panel/sheet đủ 3 tab.
- Điều hướng dưới gồm các mục chính; Settings/Profile vẫn truy cập được.

## 5. Dữ liệu tối thiểu mỗi component cần

### Conversation list item

- `id`, `kind` (`messages-personal`, `messages-group`, `monitor-1-1`, `monitor-group`)
- `title`, `subtitle/role`, `avatar`, `presence/status`
- `lastMessagePreview`, `lastMessageAt`, `unreadCount`
- `selected`, `permission` (`member`, `viewer-grant`, `none`)

### Timeline message

- `id`, `senderId`, `senderName`, `senderRole`, `sentAt`
- `alignment` suy ra từ loại màn hình và vị trí cố định của người gửi
- `body`, `attachments[]`, `links[]`, `code/log` khi có
- `deliveryState/readState` khi dữ liệu hỗ trợ

### Right rail

- `participants[]`: avatar, tên, role, loại đối tượng, trạng thái, hoạt động gần nhất
- `documents[]`: loại file/media/link, tên, metadata, người gửi, thời gian, quyền mở/tải, trạng thái
- `activities[]`: `eventType` (Relay event thuần), `actor`, `object`, `occurredAt`; nhãn hiển thị suy ra dạng `<event> · <actor>`, không chứa mô tả công việc tự do
- `viewerPermission`: thành viên/chỉ xem, người cấp, trạng thái grant, hạn grant khi có

## 6. Trạng thái bắt buộc

Mỗi danh sách, timeline, Directory, Tài liệu, Hoạt động phải có:

- **Đang tải:** skeleton đúng bố cục, không nhảy layout.
- **Trống:** line icon, tiêu đề, giải thích, hành động tiếp theo nếu có quyền.
- **Lỗi:** thông báo dễ hiểu, thử lại; không stack trace/token.
- **Không có quyền:** nói rõ chưa được cấp quyền, liên hệ Owner/Admin; không hiện dữ liệu một phần ngoài grant.
- **Mất kết nối/cũ dữ liệu:** ghi thời điểm cập nhật gần nhất khi phù hợp.

## 7. Tiêu chí nghiệm thu wireframe/UI

1. Desktop 901px trở lên hiện đủ sidebar + danh sách + timeline + cột phải; không màn hội thoại nào trông như 2 cột.
2. Cột phải có đủ Thông tin/Tài liệu/Hoạt động, thành viên/role/trạng thái, file/media/link, hoạt động/audit và quyền xem.
3. Màn hẹp không ẩn mất cột phải; truy cập bằng panel/sheet/màn phụ.
4. Sidebar đủ 6 mục, line icon nhất quán, không emoji.
5. Messages/Monitor dùng chung component; chỉ khác quyền, composer/read-only và logic căn bong bóng.
6. Monitor 1-1 cố định trái/phải; Monitor nhóm tất cả trái; Messages người đăng nhập phải.
7. Monitor read-only và chỉ hiện thread được cấp grant.
8. Directory đủ Humans/Agents/Departments.
9. [M8.5] Login token-transition đúng màu KANSO; token agent trong Settings. [M9] Login SaaS, không dán `kv_`.
10. Danh sách có preview, thời gian, badge, trạng thái; chuyển khu vực rồi quay lại không mất state hợp lệ.
11. Hoạt động không dùng thẻ sự kiện lớn; hàng gọn, icon nhỏ, nội dung một dòng, thời gian phụ và khoảng cách chặt theo token `--activity-*`.
12. QC bằng ảnh chụp desktop/mobile đối chiếu file này, `UI-CHOT-M8.md` và token trước khi nghiệm thu.
### Avatar nhóm

- Hội thoại nhóm **không dùng một avatar chữ cái đầu duy nhất** như hội thoại cá nhân.
- Ưu tiên avatar xếp chồng của 2–3 thành viên đại diện, kèm badge số thành viên còn lại/tổng số thành viên khi phù hợp.
- Nếu chưa có ảnh thành viên, dùng line icon nhiều người (people) trong khung avatar + badge số thành viên.
- Áp dụng nhất quán ở danh sách Messages/Monitor, header timeline nhóm, cột phải và mobile; avatar từng tin nhắn vẫn là avatar cá nhân của người gửi.


## Amendment Codex review PR #26
Wireframe login là `[M8.5] token transition`, không phải `[M9] SaaS login`. Activity rows chỉ event backend thật; ACK không đồng nghĩa hoàn thành. Preview/search/documents chỉ trong quyền participant/Monitor grant. Group avatar stacked + count; filter Messages Cá nhân, Monitor Trực tiếp.
- **Responsive không tràn ngang (đã gồm padding/border):** mọi cột `box-sizing:border-box`, chiều rộng cột đã gồm padding ngang và border của cột đó; không cộng padding/border lần nữa vào cột, nhưng phải cộng khung ngoài (padding trang + border khung app) khi kiểm tra viewport. ≥1200px: cột 76 + 340 + timeline min 420 + cột phải 320 = 1156, cộng padding trang 16×2 + border khung 1×2 = 1190 ≤ 1200. 1001–1199px: 72 + 280 + minmax(320px,1fr) + 280 = 952, cộng padding trang 12×2 + border 1×2 = 978 ≤ 1001. 901–1000px: 72 + 240 + minmax(280px,1fr) + 260 = 852, cộng 12×2 + 1×2 = 878 ≤ 901. ≤900px cột phải chuyển panel/sheet. Nội dung khả dụng tối thiểu sau padding/border trong cột: ≥1200 danh sách 340−16×2−1=307, timeline 420−26×2=368, cột phải 320−20×2−1=279; 1001–1199 danh sách 280−12×2−1=255, timeline 320−20×2=280, cột phải 280−16×2−1=247; 901–1000 danh sách 240−12×2−1=215, timeline 280−16×2=248, cột phải 260−16×2−1=227. Item con dùng `minmax(0,…)`/`min-width:0`, không `min-width` cố định lớn hơn nội dung khả dụng của cột chứa; token trong `global-tokens.css` và wireframe HTML phải khớp ở mọi breakpoint.
