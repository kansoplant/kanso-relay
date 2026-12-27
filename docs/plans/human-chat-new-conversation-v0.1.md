# Kế hoạch nối UI tạo cuộc trò chuyện mới cho human chat

Trạng thái: kế hoạch để Codex review trước khi code. Chưa merge, chưa deploy.

## Bối cảnh

Human chat đã triển khai gửi/trả lời trong cuộc trò chuyện có sẵn, nhưng Messenger của Owner hiện có 0 hội thoại và chưa có nút tạo cuộc trò chuyện mới, nên chưa chọn agent để bắt đầu nhắn được.

## Mục tiêu

Người dùng đã đăng nhập bấm “Cuộc trò chuyện mới”, chọn một hoặc nhiều agent, hệ thống tạo hoặc mở đúng cuộc trò chuyện, rồi hiện composer để gửi tin/file/hình ngay.

## Phạm vi

- Nút tạo mới ở cột danh sách Messenger, dùng được desktop và mobile.
- Hộp chọn thành viên: tìm kiếm, chọn một agent cho DM hoặc nhiều agent cho nhóm, hiện tên chính và chức danh nhỏ, trạng thái chọn rõ ràng.
- Dùng lại backend tạo thread và quyền thành viên hiện có; không mở quyền ngoài thread, không suy ra quyền từ Monitor.
- DM với cùng một agent phải mở lại cuộc trò chuyện cũ thay vì tạo trùng; nhóm mới tạo thread mới.
- Sau khi tạo, điều hướng tới thread, tải danh sách, focus composer; lỗi hiển thị tại chỗ và giữ lựa chọn để thử lại.
- Không thêm typing/seen/reaction/realtime, thẻ quyết định, kênh ngoài hoặc thu hồi `kv_`.

## Cách chia việc song song an toàn

1. Một owner chốt hợp đồng API/DTO tạo thread, chống trùng DM và lỗi quyền trước.
2. Sau khi hợp đồng chốt, UI chọn thành viên và test mô phỏng làm song song ở file riêng.
3. Hanah tích hợp, QC dữ liệu mô phỏng desktop/mobile, gom một PR rồi bàn giao Codex một lần.

## Kiểm tra mô phỏng bắt buộc

- Tạo DM mới, mở lại DM cũ không trùng, tạo nhóm nhiều agent.
- Tìm không kết quả, bỏ chọn, gửi lỗi quyền/mạng và thử lại.
- Mobile 360–390px: nút, hộp chọn, danh sách và composer không tràn, chạm tối thiểu 44px.
- Agent trả lời người cùng thread; người ngoài thread không gửi/đọc được.
- ES-21/ES-22: tách component/hook riêng, không dồn thêm vào file đã chạm trần.

## Cổng quyết định

- Owner duyệt kế hoạch và phạm vi trước khi code.
- Merge/deploy bản thử cần Owner duyệt riêng sau Codex review đạt.
