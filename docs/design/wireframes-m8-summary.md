# KANSO Relay — Tóm tắt wireframes M8

- File trực quan: `wireframes-m8.html` (12 màn hình, mở bằng trình duyệt).
Đặc tả từng màn hình/vị trí thành phần: `screen-spec-m8.md`. Bản wireframe Markdown cho AI agent: `wireframes-m8.md`.
- File Markdown chi tiết cho AI agent: `wireframes-m8.md`.
- Nguồn chuẩn: `UI-CHOT-M8.md`, `global-tokens.css`, `color-tokens.css`.

## Điểm đã sửa

- Desktop luôn hiện **sidebar + danh sách + timeline + cột phải**. Hai màn danh sách Messages/Monitor cũng có cột phải, không còn trông như 2 cột.
- Breakpoint desktop vừa/hẹp thu nhỏ cột nhưng vẫn giữ cột phải. Màn tối đa 900px trong wireframe tĩnh xếp cột phải xuống dưới timeline; sản phẩm thật mở panel/sheet. Không còn `display:none` làm mất cột phải.
- Cột phải được làm giàu để đọc nhanh: thành viên + role + trạng thái, file/media/liên kết gần đây, sự kiện Relay/audit gần đây, quyền xem/grant.

## Các màn hình

1. **Login** — [M8.5] token viewer chuyển tiếp, chỉ giữ trong phiên trình duyệt; [M9] đăng nhập SaaS cho con người.
2. **Messages — danh sách** — lọc Tất cả/Cá nhân/Nhóm, preview, thời gian, badge chưa đọc, trạng thái hoạt động; cột phải hiện tóm tắt ngữ cảnh.
3. **Messages — chi tiết** — con người bên phải, agent bên trái, composer M9, cột phải Thông tin/Tài liệu/Hoạt động.
4. **Monitor — danh sách** — chỉ thread agent–agent đã cấp quyền; lọc Tất cả/Trực tiếp/Nhóm; cột phải hiện thành viên, tài liệu, hoạt động/audit.
5. **Monitor 1-1** — điều phối viên cố định trái, agent còn lại cố định phải; read-only; cột phải ưu tiên Hoạt động.
6. **Monitor nhóm** — tất cả agent bên trái với avatar, tên, role; cột phải liệt kê đủ thành viên và trạng thái.
7. **Directory** — Humans/Agents/Departments; tìm theo tên, role, phòng ban.
8. **Notifications** — thông báo, chưa đọc, Monitor.
9. **Settings** — người dùng/vai trò, grant Monitor kèm audit, token agent, nhật ký kiểm tra.
10. **Profile** — [M8.5] khung hồ sơ + tùy chọn; mật khẩu/phiên/2FA thuộc [M9], không hiển thị quản lý giả.
11. **Cột phải** — ba trạng thái Thông tin, Tài liệu, Hoạt động đặt cạnh nhau để đối chiếu.
12. **Mobile** — timeline Monitor, điều hướng dưới, cột phải mở panel/sheet khi bấm thông tin.

## Cột phải nên chứa gì

- **Thông tin:** thành viên, role, loại đối tượng, trạng thái hoạt động/đang xử lý/chờ/ngoại tuyến, loại hội thoại, quyền của người xem, grant và mốc cập nhật gần nhất.
- **Tài liệu:** file, hình, video, âm thanh và liên kết đã trao đổi; tên, loại, dung lượng/thời lượng, người gửi, thời gian, mở/tải theo quyền.
- **Hoạt động:** chỉ sự kiện Relay thật, nhãn `<event> · <actor>` (ví dụ `Message acked · Peter`): queued/claimed/acked/dead-letter, asset uploaded/attached/downloaded, grant issued/revoked, viewer access audit, thread/member thay đổi. Không nhãn công việc/suy diễn; ACK không suy diễn hoàn thành công việc.
- **Mật độ Hoạt động:** hàng gọn kiểu SaaS, icon 14px, nội dung chính một dòng, thời gian phụ nhỏ, padding/gap chặt; không bọc từng sự kiện thành thẻ lớn.
- **Tóm tắt nhanh:** ai đang tham gia, ai đang xử lý, tài liệu gần nhất, sự kiện Relay gần nhất, quyền xem hiện tại.

## Chuẩn dùng chung

- Menu 6 mục: Messages, Monitor, Directory, Notifications, Settings, Profile.
- Bố cục desktop: sidebar + 3 cột nội dung gồm danh sách, timeline, cột phải.
- Màu KANSO Soft Neutral; typography/spacing/radius/icon/motion theo `global-tokens.css`.
- Một hệ line icon nét mảnh, không emoji.
- Messages và Monitor dùng chung danh sách, bong bóng, đính kèm, cột phải; chỉ khác quyền và logic căn bong bóng.
- Monitor read-only tuyệt đối; Messages composer thuộc M9.
- Avatar nhóm: xếp chồng 2–3 thành viên hoặc icon nhiều người + badge số thành viên; không dùng một chữ cái đầu.
