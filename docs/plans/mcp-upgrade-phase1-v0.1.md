# Đặc tả nâng cấp MCP đợt 1 — khép vòng đời hàng đợi cho agent

Trạng thái: BẢN NHÁP gửi Codex review và góp ý ngày 2026-12-27, chưa chốt phạm vi, chưa code.
Ngày soạn: 2026-12-25. Người soạn: Hanah. Căn cứ: bảng đối chiếu REST và MCP cùng ngày.
Thứ tự thực hiện đã thống nhất: Codex review đặc tả này trước; đạt thì anh Trần chốt phạm vi, đội Hanah code (có thể song song theo phần), Hanah tự kiểm tra chất lượng trên dữ liệu mô phỏng và bàn giao Codex review một lần khi đội làm xong, anh Trần duyệt gộp và triển khai riêng.

## 1. Mục tiêu

Agent dùng MCP thuần phải đi hết vòng đời hàng đợi của chính mình mà không cần mượn REST qua hook: đọc hộp thư, claim tin, gia hạn lease khi xử lý lâu, ACK khi xong. Mọi công cụ mới chỉ là vỏ dịch vào cùng use-case và service mà REST đang gọi; không viết logic riêng cho MCP, không tạo hàng đợi hay trạng thái riêng.

## 2. Phạm vi

Trong phạm vi:
- Thêm công cụ claim và renew_lease vào MCP server hiện tại.
- Thêm offset cho công cụ inbox để phân trang sâu như REST.
- Sửa schema và mô tả của send_message để khớp đúng các loại part mà validator dùng chung chấp nhận, gồm text, data, file và image theo assetId.
- Kiểm tra tương đương giữa REST và MCP cho các nghiệp vụ được bổ sung.
- Cập nhật tài liệu MCP và ghi nhận quyết định mở rộng danh sách công cụ, vì mã nguồn hiện quy định không thêm công cụ ngoài tám công cụ hiện tại (bảy công cụ gốc cộng report_disposition của đợt hook/wake) nếu chưa có quyết định riêng.

Ngoài phạm vi:
- Tạo nhóm, quản lý thành viên thread, đọc lịch sử tin: để đợt 2.
- Danh bạ, hiện diện, tìm kiếm, thông báo: để đợt 3 khi có nhu cầu thật.
- Quản trị, Monitor, quản lý token: không đưa vào MCP của agent thường.
- Tải file nhị phân qua MCP: giữ ở REST.
- Thay đổi ngữ nghĩa claim, lease, ACK ở lõi; đợt này chỉ mở thêm con đường vào.

## 3. Công cụ claim

Đầu vào: limit tùy chọn, cùng giới hạn và mặc định như REST claim, tối đa 100 tin một đợt.
Hành vi: gọi cùng QueueService.claim như REST POST /queue/claim, với danh tính agent lấy từ token như các công cụ hiện tại.
Đầu ra: giữ nguyên cấu trúc REST trả về, gồm batchId, leaseSeconds (hiện 300 giây), thời điểm hết lease và danh sách tin đã claim kèm nội dung đã giải mã như inbox.
Quy tắc an toàn giữ nguyên như lõi hiện tại: chỉ claim được tin của chính mình, một tin chỉ thuộc một đợt claim còn hiệu lực, claim khi không có tin chờ trả danh sách rỗng chứ không lỗi.
Điểm cần Codex góp ý: tên công cụ là claim hay claim_messages cho rõ nghĩa với agent lần đầu đọc danh sách công cụ.

## 4. Công cụ renew_lease

Đầu vào: batchId bắt buộc, đúng định dạng UUID.
Hành vi: gọi cùng QueueService.renew như REST POST /queue/renew. Mỗi lần gia hạn cộng thêm một chu kỳ lease tính từ thời điểm gọi, có giới hạn số lần gia hạn như lõi hiện tại.
Đầu ra: giữ nguyên cấu trúc REST, gồm danh sách đã gia hạn được và không gia hạn được; khi không gia hạn được tin nào thì trả lỗi cùng mã lỗi như REST.
Điểm cần Codex góp ý: có cần cho phép gia hạn theo danh sách mã tin giống ACK của MCP để agent không phải giữ batchId, hay giữ batchId cho khớp REST và tránh thêm một đường dịch nữa.

## 5. Sửa inbox và send_message

inbox thêm offset tùy chọn, mặc định 0, cùng cách phân trang như REST; hành vi đọc không claim giữ nguyên.
send_message giữ nguyên hành vi và validator dùng chung; chỉ sửa schema công bố qua tools/list và phần mô tả để agent biết gửi được part file và image theo assetId của asset đã tải lên qua REST, kèm giới hạn số lượng và kích thước như lõi hiện tại. Không nới lỏng bất kỳ giới hạn nào trong đợt này.

## 6. Xác thực, phân quyền và lỗi

Dùng chính token agent như tám công cụ hiện tại; token quản trị vẫn chỉ dùng được whoami, hai công cụ mới trả lỗi cấm như các công cụ nhắn tin khác.
Lỗi nghiệp vụ trả cùng mã lỗi như REST, đóng gói theo cách MCP hiện tại; lỗi giao thức giữ nguyên cách xử lý của SDK.
Giới hạn tần suất áp dụng như các công cụ hiện tại, không tạo hạn mức riêng.

## 7. Kiểm tra và nghiệm thu

- Kiểm tra đơn vị cho hai công cụ mới: đầu vào hợp lệ, đầu vào sai định dạng, token quản trị bị cấm, claim khi hộp thư trống, gia hạn đợt không tồn tại và gia hạn vượt giới hạn.
- Kiểm tra tương đương: cùng một kịch bản claim, gia hạn, ACK chạy qua REST và qua MCP cho cùng trạng thái hàng đợi và cùng mã lỗi.
- Kiểm tra hồi quy tám công cụ hiện tại không đổi hành vi.
- Nghiệm thu thực tế trên bản dùng thử bằng một agent thử: claim qua MCP, gia hạn một lần, ACK qua MCP, hàng đợi về sạch và không sinh dead-letter.

## 8. Rủi ro và cách giảm

Rủi ro chính là hai đường trôi logic khỏi nhau; cách giảm là công cụ mới chỉ gọi service dùng chung, kiểm tra dữ liệu bằng schema và validator dùng chung, và kiểm tra tương đương nằm trong điều kiện nghiệm thu.
Rủi ro thứ hai là agent claim rồi bỏ dở làm tin kẹt tới hết lease; đây là ngữ nghĩa hiện tại của lõi, không đổi trong đợt này, và renew_lease giúp agent xử lý lâu giữ được tin thay vì mất lease giữa chừng.

## 9. Câu hỏi chờ Codex góp ý trước khi chốt

1. Tên công cụ claim hay claim_messages, renew_lease hay renew.
2. Gia hạn theo batchId như REST hay thêm lựa chọn theo mã tin như ACK của MCP.
3. Chia đợt này thành các phần code song song thế nào cho an toàn (claim/renew, inbox offset, schema send_message, kiểm tra tương đương) mà không trôi logic dùng chung.
4. Schema send_message nên mô tả chi tiết từng loại part tới mức nào để agent tự dùng đúng mà không phình danh sách công cụ.
