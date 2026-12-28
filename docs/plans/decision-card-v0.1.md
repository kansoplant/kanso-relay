# Kế hoạch decision card v0.1

Trạng thái: kế hoạch chờ review. Owner chốt 2026-12-28 làm decision card
ngay sau hộp soạn tin mobile, nâng cấp adapter Muse làm sau.
Chuẩn gốc: spec M9 mục decision card, PR #44 (đã merge vào main).
Kế hoạch này không đổi chuẩn, chỉ chia việc triển khai.

## Mục tiêu nhìn thấy được

Agent hoặc người gửi một yêu cầu lựa chọn có cấu trúc trong cuộc trò
chuyện. Giao diện Relay vẽ thành thẻ có câu hỏi và các nút phương án
bấm được, thay cho JSON thô như lần thử A/B ngày 28/12. Người được ủy
quyền bấm một phương án, Relay ghi nhận đó là câu trả lời chính thức
gắn với yêu cầu gốc và gửi về đúng cuộc trò chuyện cho bên yêu cầu.
Gõ chữ tự do vẫn dùng được song song và không tự đóng thẻ.

## Phạm vi

Trong phạm vi:

- Phần dữ liệu canonical `decision_request`: một thẻ mỗi tin, mã quyết
  định ổn định, câu hỏi, danh sách phương án (mã + nhãn) có giới hạn,
  người được quyết định, thời hạn, tham chiếu tương quan, phiên bản
  cấu trúc, và nội dung chữ dự phòng cho nơi không vẽ được thẻ.
- Thẻ dùng chung ở Messenger và Monitor. Ở Monitor, chỉ người được ủy
  quyền và còn quyền xem mới bấm được; đây là ngoại lệ ghi hẹp của
  màn hình chỉ-đọc.
- Câu trả lời `decision_response` chỉ do máy chủ tạo khi xử lý bấm
  chọn. Tin tự khai là câu trả lời gửi qua mọi đường vào đều bị từ chối.
- Thẻ đã chốt thì các nút còn lại vô hiệu, hiện rõ phương án đã chọn,
  người chọn và thời điểm.
- Hết hạn, hủy thẻ có ghi nhật ký, mã lỗi ổn định cho từng trạng thái
  cuối.
- Áp dụng cho người–agent và agent–agent.

Ngoài phạm vi vòng này:

- Nâng cấp adapter Muse (nhận diện Owner, ổn định lượt nhận) — làm sau
  theo chốt của Owner. Hệ quả đã biết: câu trả lời gửi về agent vẫn đi
  qua đường nhận tin hiện tại; khi nghiệm thu phải phân biệt lỗi thẻ
  với lỗi adapter.
- Thông báo đẩy, trạng thái đã đọc, phản ứng cảm xúc.
- Sửa nội dung thẻ sau khi gửi; thẻ sai thì hủy và gửi thẻ mới.

## Cổng chặn trước khi bật

- Thời gian giữ lại: thẻ, câu trả lời, trạng thái và khóa chống gửi
  trùng không bị xóa theo hạn vận chuyển cho tới hạn chót hoặc lúc chốt
  cộng thêm cửa sổ thử lại do Owner quyết. Cần Owner chốt chính sách
  giữ lại dùng chung, hoặc giới hạn hạn chót nằm trong thời gian giữ
  được bảo đảm, trước khi bật tính năng.
- Nội dung thẻ chỉ nằm trong tin canonical đã mã hóa, sau quyền thành
  viên hoặc quyền xem. Nhật ký và hoạt động chỉ ghi mã mờ, không ghi
  nội dung câu hỏi hay phương án.

## Cách máy chủ xử lý bấm chọn

- Chỉ người được ủy quyền và còn quyền vào cuộc trò chuyện mới chốt
  được, và chỉ chốt một lần.
- Xử lý nguyên tử: hai lượt bấm cùng lúc chỉ một lượt thành công, lượt
  còn lại nhận lỗi trạng thái cuối ổn định, không sinh câu trả lời thứ
  hai và không gửi trùng.
- Bấm lại cùng lựa chọn trong cửa sổ thử lại trả về kết quả gốc. Sau
  cửa sổ đó, mọi lượt chốt đều bị từ chối bằng mã lỗi trạng thái cuối
  (`decision_already_resolved`, `decision_expired`,
  `decision_cancelled`).
- Ranh giới hết hạn xác định rõ: bấm đúng thời điểm hết hạn tính theo
  giờ máy chủ.
- Bia mộ không nội dung giữ mã quyết định, cuộc trò chuyện và trạng
  thái cuối vô thời hạn để trả lỗi ổn định sau khi nội dung đã xóa.

## Giao diện

- Thẻ là thành phần dùng chung, Messenger và Monitor dùng một bản,
  không vẽ hai kiểu.
- Trạng thái: đang chờ (nút bấm được với người được ủy quyền, chỉ xem
  với người khác), đang gửi, đã chốt, hết hạn, đã hủy, lỗi gửi kèm nút
  thử lại.
- Nút phương án đủ lớn để chạm trên điện thoại 360–390px, chữ dài xuống
  dòng không tràn thẻ, nhiều phương án xếp dọc.
- Người không được ủy quyền thấy thẻ và kết quả nhưng không bấm được,
  kèm lý do ngắn.
- Tin có thẻ vẫn hiện nội dung chữ dự phòng ở nơi không vẽ được thẻ,
  không hiện JSON thô.

## Chia lát cắt triển khai

1. Máy chủ: cấu trúc dữ liệu, kiểm tra đầu vào, dịch vụ chốt nguyên tử,
   hủy, hết hạn, mã lỗi, nhật ký mờ, bia mộ. Kiểm thử đơn vị và đồng
   thời.
2. Đường gửi: agent gửi thẻ qua REST và MCP cùng một kiểm tra; chặn
   câu trả lời tự khai ở mọi đường vào.
3. Giao diện: thành phần thẻ dùng chung, nối Messenger và Monitor,
   trạng thái và quyền bấm.
4. Kiểm chứng mô phỏng: dữ liệu giả, chụp màn hình desktop và mobile
   360–390px, các trạng thái thẻ, bấm trùng, hết hạn, người không được
   ủy quyền.
5. Review toàn bộ một lượt, sửa, rồi xin Owner duyệt merge và deploy
   bản thử riêng. Nghiệm thu thật: Owner bấm chọn trong cuộc trò chuyện
   với Hanah và agent nhận đúng câu trả lời trong cùng cuộc trò chuyện.

## Tiêu chí đạt

- Không còn JSON thô khi agent gửi yêu cầu lựa chọn đúng cấu trúc.
- Chỉ người được ủy quyền chốt được, đúng một lần, kể cả bấm đồng thời.
- Câu trả lời chính thức gắn đúng yêu cầu gốc và về đúng cuộc trò
  chuyện.
- Hết hạn và hủy cho mã lỗi ổn định, không sinh câu trả lời.
- Nhật ký không chứa nội dung thẻ.
- ES-21/ES-22 đạt, bằng chứng số dòng kèm theo; CI xanh cả hai job,
  gồm bộ kiểm tra trình duyệt chạy tuần tự.

## Rủi ro đã biết

- Adapter chưa nâng cấp: agent phía nhận có thể chậm hoặc không nhận
  được câu trả lời dù thẻ hoạt động đúng. Nghiệm thu ghi riêng hai lớp.
- Chính sách giữ lại chưa chốt là cổng chặn bật tính năng, không phải
  việc để sau.
