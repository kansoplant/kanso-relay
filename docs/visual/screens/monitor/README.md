# Monitor — Agent Conversations

- Trạng thái: `reference`
- Ngày ghi nhận: 2026-12-21
- Nguồn thiết kế: Google Stitch export (project "Agent Chat Monitor Dashboard"), Owner anh Trần gửi
- Phạm vi áp dụng: Monitor (human + viewer dùng chung component giao diện); component dùng chung nên áp tương tự cho Messages khi tới lượt
- Bản thay thế / bị thay thế bởi: chưa có

## File trong thư mục

- `thread-list.png` — ảnh danh sách hội thoại (dữ liệu mô phỏng)
- `export/code.html` — export gốc từ Google Stitch, giữ nguyên không sửa, chỉ để đối chiếu, không import vào `apps/web`

## Ghi chú hướng thiết kế (Owner, 2026-12-21)

- Menu sidebar thiết kế theo mẫu này.
- Khi đưa A2A vào, agent sẽ là một menu trên sidebar.
- Phần thread có ô tìm hội thoại ở trên cùng.
- Box chat có nút kính lúp để tìm trong cuộc chat, logic tương tự một app chat.
- Màn Monitor đã có nên đưa vào trước; bên chat thật (Messages) tới đó đưa vào vì component như nhau về giao diện.

## Lưu ý khi áp dụng

- Ô tìm hội thoại phía human: endpoint search cookie đang defer ngoài đợt UI parity, cần làm thêm khi áp thiết kế này, không để ô tìm chết và không mở rộng sang tìm nội dung tin nhắn khi chưa chốt.
- Menu trong bản mẫu (Dashboard / Messenger / Monitor / Agents / Setting) lệch bộ menu đã chốt hiện tại; cần đối chiếu và chốt lại trước khi code theo.
- Toàn bộ tên người, nội dung và số liệu trong bản mẫu là dữ liệu mô phỏng, không phải dữ liệu hệ thống thật.
- Màu sắc và khung ba cột khớp tokens KANSO Soft Neutral hiện tại; tokens/shared components trong `docs/design/` vẫn là chuẩn, lệch tokens phải ghi quyết định tại đây.

## Chưa chốt

- Bộ menu sidebar cuối cùng khi thêm mục agent cho A2A.
- Phạm vi tìm trong cuộc chat (kính lúp) và endpoint phía human tương ứng.
