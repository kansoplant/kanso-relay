# Tên agent dòng chính, chức danh dòng phụ nhỏ

Trạng thái: spec triển khai theo chỉ đạo Owner 2026-12-26 (qua Hanah),
chờ Owner nghiệm thu visual trên trial. Không phải bản `approved`
thay thế export Messenger/Monitor đã duyệt 2026-12-22; chỉ làm rõ
cách hiện tên + chức danh (`agents.title`, PR #91) trên các bề mặt
dưới đây. Chốt cũ "header/chat chỉ hiện tên gọn"
(`app-shell-s1.md`, 2026-12-25) được thay một phần: header và danh
sách hiện thêm chức danh dòng phụ, bong bóng chat vẫn chỉ tên gọn.

## Quy tắc chung

- Một shared component `AgentNameTitle`
  (`apps/web/src/components/shared/agent-name.tsx`) render hai dòng:
  tên là dòng chính (đậm hơn, lớn hơn), chức danh là dòng phụ nhỏ
  màu secondary. Mobile cả hai dòng xuống tối đa hai dòng thay vì
  cắt `truncate` giữa chức danh (chạm không có hover); từ `md` trở
  lên một dòng, cắt `truncate`, hover hiện đủ qua `title`.
  Không inline lại cặp tên/chức danh ở từng màn.
- Cỡ chữ theo tokens hiện có, không giá trị mới: danh sách
  15/20 semibold + phụ 12/16; header cuộc chat 17/22 semibold +
  phụ 12/16; thẻ agent Cài đặt cỡ table 15/20 + phụ 13/18
  (chức danh dẫn đầu, meta `@handle · số mã`, badge trạng thái
  qua `nameSuffix`); hàng thành viên rail 13/18 + phụ 11/14; chi tiết
  Danh bạ 22/28 + phụ 13/18.
- Chức danh lấy từ trường `title`/`agentTitle` thật; dữ liệu cũ
  dạng "Tên — Chức danh" hoặc "Tên - Chức danh" (gạch ngang có
  khoảng trắng hai bên, như hàng trial "Hanah - Chief Agent" với
  `title` null trước khi chuẩn hoá dữ liệu 2026-12-26) vẫn tách
  khi hiển thị (`agentNameParts`); tên có gạch nối không khoảng
  trắng ("Mary-Jane") giữ nguyên. Không có chức danh thì dòng phụ giữ meta cũ
  (loại hội thoại · số thành viên, vai trò/phòng ban, handle),
  không để dòng trống, không bịa chức danh.

## Theo bề mặt

- **Danh sách agent** (Danh bạ tab Agent, thẻ Agent trong Cài
  đặt): tên dòng chính, chức danh dẫn đầu dòng phụ, meta còn lại
  (vai trò/phòng ban hoặc handle/số mã) nối sau bằng `·`. Thẻ
  Cài đặt bật prop tuỳ chọn `sublineTwoLines` (mặc định tắt ở
  các bề mặt khác): dòng phụ xuống tối đa hai dòng ở mọi bề
  rộng thay vì cắt một dòng từ `md`, để chức danh dài không bị
  cắt mất. Chi tiết Danh
  bạ hiện chức danh ngay dưới tên và không lặp lại trong mục
  Thông tin.
- **Danh sách cuộc chat**: DM khi biết agent của mình
  (Messages, `ownAgentId`) hiện agent đối diện — tên dòng chính,
  chức danh dòng phụ, avatar đơn. DM khi không biết phía mình
  (Monitor) giữ cả hai tên dòng chính; dòng phụ ghép từng chức
  danh với chủ của nó ("Hanah: Chief Agent · Peter: Content
  Marketing Specialist") để một chức danh duy nhất không bị đọc
  nhầm là của agent còn lại (sửa sau nghiệm thu trial PR #97). Nhóm giữ tên các thành viên
  dòng chính, dòng phụ là `Nhóm · n thành viên` (chức danh từng
  người nằm ở rail Thông tin, không nhồi vào hàng nhóm).
- **Header cuộc chat**: cùng quy tắc DM/nhóm như danh sách
  (kể cả ghép tên: chức danh ở Monitor DM); có
  chức danh thì dòng phụ là chức danh, không có thì giữ
  `Cá nhân/Trực tiếp/Nhóm · n thành viên`. Chiều cao header
  desktop giữ 64px, mobile không tràn ở 360–390px.
- **Rail Thông tin**: hàng thành viên hiện tên dòng chính, dòng
  phụ dẫn đầu bằng chức danh rồi `@handle · tham gia …` (bỏ chữ
  "Agent" thừa).
- Tìm hội thoại theo metadata khớp thêm chức danh, ngoài
  tên/handle như cũ.

## Ngoài phạm vi

- Không đổi backend/projection: `agentTitle` đã có trong thành
  viên thread, `title` đã có trong Danh bạ/Cài đặt (PR #91).
- Không đổi tên trong bong bóng chat, Activity, modal chi tiết
  mã (đã có chức danh dòng phụ), không đổi thứ tự danh sách,
  không thêm presence/preview chưa có nguồn thật.

## Nhãn cách ly cạnh giờ tin (Monitor)

- Wording chốt Owner 2026-12-26: nhãn ngắn cạnh giờ của tin,
  ví dụ `16:10 · Không được Tony xử lý`. Câu giải thích đầy đủ
  nằm trong shared tooltip khi rê chuột, focus hoặc chạm:
  "Tony không xử lý tin này vì Ethan và Tony chưa được kết nối
  quyền giao việc." Tên agent thật, động theo người gửi/người
  nhận; `@handle` chỉ là fallback cuối khi không có tên hiển
  thị. Không còn nhãn pill giữa timeline kiểu
  "Đã cách ly bởi @handle · sender không đáng tin".
- Quyền xem giữ nguyên: nhãn và `recipientDisplayName` chỉ đi
  cùng disposition trong projection Monitor (và response báo
  cáo của chính người nhận); Messages không hiện nhãn, API
  không trả disposition ngoài Monitor.
- Nhóm: mỗi người nhận cách ly có một nhãn riêng cạnh giờ tin,
  hàng meta xuống dòng (`flex-wrap`) thay vì tràn/cắt. Nguồn quan
  sát trial: ảnh chụp Monitor nhóm Hanah/Tony/Ethan do Owner gửi
  trong chat điều phối lúc 20:57 ngày 2026-12-26, cho thấy nhãn
  `17:25 · Không được Ethan xử lý` và
  `17:26 · Không được Ethan xử lý` cạnh giờ tin. Trường hợp nhiều
  nhãn đồng thời được ghim bằng test fixture trong diff này.
