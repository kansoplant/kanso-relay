# Kế hoạch nối UI tạo cuộc trò chuyện mới cho human chat

Trạng thái: kế hoạch để Codex review trước khi code. Chưa merge, chưa deploy.

## Bối cảnh

Human chat đã triển khai gửi/trả lời trong cuộc trò chuyện có sẵn, nhưng Messenger của Owner hiện có 0 hội thoại và chưa có nút tạo cuộc trò chuyện mới, nên chưa chọn agent để bắt đầu nhắn được.

## Mục tiêu

Owner bấm “Cuộc trò chuyện mới”, chọn một hoặc nhiều agent, hệ thống tạo hoặc mở đúng cuộc trò chuyện, rồi hiện composer để gửi tin/file/hình ngay.

## Phạm vi v0.1 — chỉ Owner tạo cuộc trò chuyện

- Bản đầu chỉ Owner được tạo cuộc trò chuyện mới; quản trị được ủy quyền, thành viên thường, Monitor-only và người chưa đăng nhập không thấy nút tạo.
- **Kiểm tra Owner ở máy chủ là bắt buộc, không chỉ ẩn nút ở giao diện.** Endpoint/service tạo human thread phải lấy vai trò và tổ chức từ phiên đăng nhập đã xác thực, kiểm tra `role = owner` trước khi tạo thread hoặc membership, và không tin bất kỳ trường vai trò/tổ chức nào client gửi lên. Người không phải Owner gọi API trực tiếp phải bị từ chối và không được tạo thread, membership hay tin nhắn phụ nào. Quyền gửi/trả lời trong thread đã tồn tại không đổi: thành viên của thread vẫn gửi được theo quy tắc đã chốt, nhưng quyền đó không suy ra quyền tạo thread mới trong v0.1.
- Danh sách agent trong hộp chọn lấy từ API cài đặt hiện có `GET /identity/settings/agents`, vốn chỉ dành cho Owner và đã giới hạn theo tổ chức của Owner; không thêm directory API mới trong v0.1.
- **Hợp đồng phân trang/tìm kiếm của hộp chọn:** API hiện chỉ nhận `limit`/`offset` và trả `{data,total,limit,offset}`, không có tham số tìm kiếm phía máy chủ. Hộp chọn phải tải đủ mọi trang bằng `limit=100`, tăng `offset` theo số bản ghi đã nhận cho tới khi đủ `total` (dùng lại cơ chế tải đủ trang hiện có), khử trùng theo `id` và số `id` duy nhất phải đạt `total` (một bản ghi lặp do phân trang `offset` trên danh sách đang thay đổi có thể làm mất một agent khác trong khi `total` không đổi), rồi mới tìm kiếm phía client trên toàn bộ danh sách đã tải theo tên hiển thị, handle và chức danh. Không được chỉ tải trang đầu rồi tìm kiếm, vì agent từ vị trí 101 trở đi sẽ biến mất lặng lẽ. Nếu một trang rỗng trước khi đủ `total`, tổng số thay đổi bất thường, số `id` duy nhất không đạt `total` hoặc bất kỳ trang nào lỗi, hộp chọn phải báo lỗi tải chưa đủ, giữ trạng thái không cho tạo và cho thử tải lại; không dùng danh sách bị cắt ngắn như thể đã đầy đủ. Chỉ agent `active` mới chọn được; agent `suspended` không xuất hiện trong kết quả chọn.
- Mở cho thành viên thường là phạm vi sau, cần hợp đồng danh bạ theo tổ chức riêng và Owner chốt trước khi làm.
- Nút tạo mới ở cột danh sách Messenger, dùng được desktop và mobile.
- Hộp chọn thành viên: tìm kiếm, chọn một agent cho DM hoặc nhiều agent cho nhóm, hiện tên chính và chức danh nhỏ, trạng thái chọn rõ ràng.
- Dùng lại backend tạo thread và quyền thành viên hiện có, bổ sung kiểm tra Owner phía máy chủ nêu trên; không mở quyền ngoài thread, không suy ra quyền từ Monitor.
- DM với cùng một agent phải mở lại cuộc trò chuyện cũ thay vì tạo trùng; nhóm mới tạo thread mới.
- Sau khi tạo, điều hướng tới thread, tải danh sách, focus composer; lỗi hiển thị tại chỗ và giữ lựa chọn để thử lại.
- Không thêm typing/seen/reaction/realtime, thẻ quyết định, kênh ngoài hoặc thu hồi `kv_`.

## Cách chia việc song song an toàn

1. Một owner chốt hợp đồng API/DTO tạo thread, kiểm tra Owner phía máy chủ, chống trùng DM, lỗi quyền và hợp đồng phân trang/tìm kiếm của hộp chọn trước.
2. Sau khi hợp đồng chốt, UI chọn thành viên và test mô phỏng làm song song ở file riêng.
3. Hanah tích hợp, QC dữ liệu mô phỏng desktop/mobile, gom một PR rồi bàn giao Codex một lần.

## Kiểm tra mô phỏng bắt buộc

- Tạo DM mới, mở lại DM cũ không trùng, tạo nhóm nhiều agent.
- **Hồi quy quyền tạo thread phía máy chủ:** Owner tạo được; quản trị được ủy quyền, thành viên thường, Monitor-only và chưa đăng nhập không thấy nút, không lấy được danh sách agent qua API cài đặt và bị máy chủ từ chối khi gọi tạo thread trực tiếp, kể cả khi tự thêm trường vai trò/tổ chức giả vào yêu cầu. Sau mỗi lần bị từ chối, kiểm tra không có thread, membership hay tin nhắn nào được tạo. Thành viên thường vẫn gửi được trong thread có sẵn mà họ là thành viên, để chứng minh kiểm tra Owner chỉ khóa hành động tạo mới chứ không phá quyền chat đã chốt.
- Cách ly tổ chức: Owner chỉ thấy và chọn được agent cùng tổ chức; agent thuộc tổ chức khác không xuất hiện trong hộp chọn và bị từ chối nếu gửi mã trực tiếp.
- **Hồi quy phân trang/tìm kiếm hộp chọn:** dữ liệu mô phỏng hơn 100 agent, gồm agent đích ở vị trí sau 100; hộp chọn tải đủ mọi trang, tìm thấy và chọn được agent đích theo tên/handle/chức danh, không trùng lặp. Mô phỏng trang giữa lỗi, trang rỗng trước khi đủ `total` và `total` thay đổi: hộp chọn báo tải chưa đủ, không cho tạo bằng danh sách cắt ngắn và thử lại được. Agent `suspended` không chọn được.
- Tìm không kết quả, bỏ chọn, gửi lỗi quyền/mạng và thử lại.
- Mobile 360–390px: nút, hộp chọn, danh sách và composer không tràn, chạm tối thiểu 44px.
- Agent trả lời người cùng thread; người ngoài thread không gửi/đọc được.
- ES-21/ES-22: tách component/hook riêng, không dồn thêm vào file đã chạm trần.

## Cổng quyết định

- Owner đã chốt v0.1 chỉ Owner tạo cuộc trò chuyện ngày 2026-12-27.
- Merge/deploy bản thử cần Owner duyệt riêng sau Codex review đạt.
