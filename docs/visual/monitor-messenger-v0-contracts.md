# Monitor/Messenger — V0 contracts (visual remediation)

Trạng thái: `approved` — Owner anh Trần duyệt màn Monitor/Messenger
desktop + mobile và chốt bắt đầu triển khai, 2026-12-22. Kế hoạch
v0.2 đã được Codex APPROVE với cổng V0 này. Mẫu chuẩn:
`screens/messenger/`, `screens/monitor/`,
`screens/mobile-chat-slideover/` (export dữ liệu mô phỏng).
PWA tách vòng riêng, ngoài phạm vi vòng này.

## 1. URL canonical (mode + thread)

| Đường dẫn | Màn hình |
| --- | --- |
| `/messenger` | Messenger, danh sách |
| `/messenger/<threadId>` | Messenger, một hội thoại |
| `/monitor` | Monitor, danh sách |
| `/monitor/<threadId>` | Monitor, một hội thoại |
| `/settings/<menu>`, `/profile` | Settings / Profile (đã chốt trước) |

- `/messenger`, không phải `/messages`: `/messages` là prefix API
  Relay được nginx proxy, reload/deep-link ở đó không tới được SPA.
- Reload, deep-link, Back/Forward khôi phục đúng mode + thread.
  Chọn hội thoại push URL; auto-mở hội thoại đầu trên desktop
  replace URL; quay lại danh sách push URL gốc của mode.
- Thread không tồn tại/không có quyền: trạng thái an toàn (danh
  sách + thông báo không còn khả dụng), URL replace về gốc mode,
  không lộ metadata của thread. Mode không có quyền và đường dẫn
  lạ redirect (replace) về mode landing.
- URL chỉ chứa mode + threadId; server vẫn kiểm quyền từng request.
  Thay đổi quyền/identity xoá nội dung, trạng thái và threadId
  trên URL.

## 2. Capability theo entry/role

Cùng một UI, khác quyền; không đổi authorization.

| Entry | Messenger | Monitor | Khác |
| --- | --- | --- | --- |
| Cookie Owner | Hội thoại mình tham gia, chỉ xem (gửi tin chưa có) | Agent–agent mặc định, chỉ xem; quản lý người quan sát | Settings, Profile; không chuông (chưa có capability) |
| Cookie Admin | Như trên theo routing server | Theo grant/routing server | Settings theo role, Profile |
| Cookie Participant | Hội thoại mình tham gia, chỉ xem | Chỉ khi được cấp grant | Profile; không Settings |
| Cookie Monitor-only | Không | Hội thoại được cấp grant, chỉ xem | Profile |
| Token `kv_` viewer | Hội thoại được cấp, chỉ xem | Hội thoại được cấp grant, chỉ xem | Notifications + badge chưa đọc, tìm metadata (Directory), Profile; **không** Settings, **không** mượn cookie/admin, không quản lý người quan sát |
| Token admin `kr_` | Metadata hội thoại (không nội dung) | Không thay Monitor grant — màn hình giải thích cần viewer token | Directory, Notifications, Settings bảo mật, Profile |

- Monitor luôn chỉ đọc. Messenger người thật rỗng thật cho tới khi
  có membership/gửi tin: không composer giả, không gửi thành công giả.
- Tìm kiếm là metadata (danh bạ/hội thoại/tài liệu được thấy),
  không phải tìm toàn văn nội dung tin; nhãn UI nói rõ điều này.
- Mobile nav theo capability: mục tiêu Dashboard/Messenger/
  Monitor/Danh bạ, nhưng vòng này Dashboard/Danh bạ chưa có
  capability thật ở đường cookie nên không tạo tab trống/nút chết —
  chỉ hiện mục dùng được (Messenger/Monitor; chuông/bánh răng ở
  header khi có capability). `kv_` giữ Notifications/tìm metadata
  thật của nó và không có tab Settings chết.

## 3. Trường ẩn do thiếu nguồn uỷ quyền

Không bịa số liệu, không nút chết. Chỉ hiện khi API thật có:

- Presence (đang online), đã xem/seen: ẩn mọi entry.
- Preview tin cuối: ẩn; dòng danh sách chỉ hiện loại hội thoại +
  số thành viên thật.
- Thời gian: chỉ hiện `updatedAt` của thread từ API, nhãn truy cập
  ghi rõ "Cập nhật …"; không gọi là thời gian tin cuối.
- Unread/badge: chỉ `kv_` (nguồn notifications thật); cookie ẩn.
- Số đếm danh sách là tổng thật từ API theo filter, không phải số
  dòng đã tải.

## 4. Activity — nhãn thuần truyền tin

Chỉ hiện sự kiện Relay thật từ contract hiện hành; thiếu nguồn thì
rỗng thật. ACK/claim chỉ xác nhận truyền tin — không phải đã đọc,
nhận việc hay hoàn thành. Không dùng nhãn nhận việc/đang xử lý/
hoàn thành/checkpoint/work failure. Nhãn hiện hành (tiếng Việt):
tin vào hàng đợi truyền, tin được claim để truyền, đã xác nhận
truyền tin (ACK), tin vào dead-letter, file tải lên/đính kèm/tải
xuống, cấp/thu hồi/hết hạn quyền Monitor, audit mở Monitor, tạo
hội thoại, thêm/gỡ thành viên, cấp/thu hồi token.

## 5. Cột phải Thông tin / File / Hoạt động

- Thứ tự tab thống nhất Messenger/Monitor, desktop và slide-over
  phải trên mobile/tablet hẹp.
- File: icon theo loại + tên + dung lượng + người gửi + thời gian,
  bấm mở/tải; phạm vi ghi rõ **"File trong tối đa 50 tin đã tải
  gần nhất"** — không gọi là toàn bộ file của hội thoại.
- Thông tin: loại hội thoại, quyền của bạn, thành viên, tạo/cập
  nhật thật. Admin metadata không thấy File nội dung.

## 6. Responsive + accessibility mỗi slice

- Desktop: sidebar + danh sách + timeline + cột phải; tablet hẹp:
  cột phải thành slide-over; mobile: danh sách trước, mở hội thoại
  toàn màn, quay lại danh sách, bottom nav theo capability.
- Tabs dùng roving tabindex + phím mũi tên/Home/End; slide-over là
  dialog, Escape đóng, focus vào nút Đóng khi mở và trả focus về
  nút mở khi đóng; vùng chạm tối thiểu 44px.
- Nghiệm thu: dữ liệu mô phỏng trước deploy (keyboard/focus/
  breakpoint/mất quyền); sau deploy duyệt riêng mới kiểm tra dữ
  liệu trial thật hai đường vào, desktop/mobile, Messenger/
  Monitor, 3 tab, rỗng/lỗi/mất quyền. Không deploy, không tắt
  `kv_`, không restart watcher trong vòng này.
