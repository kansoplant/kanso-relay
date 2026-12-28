# Kế hoạch decision card v0.1

Trạng thái: kế hoạch chờ review lại. Owner chốt 2026-12-28 làm decision
card ngay sau hộp soạn tin mobile, nâng cấp adapter Muse làm sau.
Chuẩn gốc: `docs/m9/spec-m9-human-participation.md` mục 4.8 (PR #44).
Kế hoạch này không đổi chuẩn, chỉ chia việc triển khai và khóa các cổng
an toàn/lưu trữ trước khi code.

## Mục tiêu nhìn thấy được

Agent hoặc người gửi một yêu cầu lựa chọn có cấu trúc trong cuộc trò
chuyện. Giao diện Relay vẽ thành thẻ có câu hỏi và các nút phương án
bấm được, thay cho JSON thô như lần thử A/B ngày 28/12. Người được ủy
quyền bấm một phương án, Relay ghi nhận đó là câu trả lời chính thức
gắn với yêu cầu gốc và gửi về đúng cuộc trò chuyện cho bên yêu cầu.
Gõ chữ tự do vẫn dùng được song song và không tự đóng thẻ.

## Phạm vi

Trong phạm vi:

- Phần dữ liệu canonical `decision_request`: tối đa một thẻ mỗi tin,
  `decision_id` ổn định duy nhất toàn hệ, `schema_version` bắt đầu 1,
  câu hỏi, 2–8 phương án bất biến (mã + nhãn), 1–16 người được quyết
  định, `expires_at` bắt buộc trong tương lai và không quá 30 ngày,
  tham chiếu tương quan, và phần chữ canonical dự phòng trong cùng tin.
- Thẻ dùng chung ở Messenger và Monitor. Ở Monitor, chỉ người thuộc
  `deciders` và còn grant xem hợp lệ mới bấm được; đây là ngoại lệ ghi
  hẹp duy nhất của màn hình chỉ-đọc, không mở ô soạn hay quyền ghi khác.
- Câu trả lời `decision_response` chỉ do dịch vụ giải quyết nguyên tử
  phía máy chủ tạo. Tin tự khai là câu trả lời qua REST, MCP,
  import/adapter ngoài đều bị từ chối `decision_response_forbidden`.
- Thẻ đã chốt thì các nút còn lại vô hiệu, hiện rõ phương án đã chọn,
  người chọn và thời điểm. Hết hạn/hủy có ghi nhật ký mờ và mã lỗi ổn
  định cho từng trạng thái cuối.
- Áp dụng cho người–agent và agent–agent. Chỉ định `deciders` không cấp
  quyền đọc/gửi: người quyết định vẫn phải còn quyền truy cập cuộc hợp
  lệ (thành viên hoặc grant xem) tại thời điểm chọn.

Ngoài phạm vi vòng này:

- Nâng cấp adapter Muse (nhận diện Owner, ổn định lượt nhận) — làm sau
  theo chốt của Owner. Hệ quả đã biết: câu trả lời gửi về agent vẫn đi
  qua đường nhận tin hiện tại; khi nghiệm thu phải phân biệt lỗi thẻ
  với lỗi adapter.
- Thông báo đẩy, trạng thái đã đọc, phản ứng cảm xúc.
- Sửa nội dung thẻ sau khi gửi; thẻ sai thì hủy và gửi thẻ mới.

## Cổng lưu trữ bắt buộc trước khi bật (P1)

Đây là cổng chặn triển khai/bật tính năng, không phải việc để sau:

- Chỉ bật decision card sau khi Owner chốt chính sách lưu trữ dùng chung
  và chính sách đó mở rộng rõ cho hiện vật quyết định, gồm độ dài cửa
  sổ thử lại sau chốt/hủy/hết hạn. Chưa có quyết định đó thì không tự
  suy ra số ngày thay Owner và không bật tính năng, kể cả trên bản thử
  với dữ liệu thật.
- **Bất biến lưu trữ:** tin `decision_request`, tin `decision_response`,
  trạng thái thẻ đầy đủ và bản ghi idempotency/kết quả gốc được giữ ít
  nhất tới `max(expires_at, thời điểm chốt/hủy) + cửa sổ thử lại`.
  TTL vận chuyển (đã ACK xóa sau 24 giờ, chưa ACK hết hạn sau 7 ngày)
  chỉ được hết hạn mục hàng đợi `queue_entries`; nó không được xóa hay
  thu gom hiện vật quyết định trước mốc trên, kể cả cuộc agent–agent
  thuần và kể cả sau ACK.
- Khi gửi thẻ, máy chủ kiểm chứng `expires_at` nằm trong chân trời lưu
  trữ bảo đảm. Nếu chính sách Owner chốt ngắn hơn 30 ngày + cửa sổ thử
  lại, hạn quyết định tối đa bị chặn trong chân trời đó; thẻ vượt chân
  trời bị từ chối `decision_validation_failed`, không nhận thẻ rồi để
  dữ liệu bị xóa trước hạn quyết định.
- Thẻ hết hạn chưa chốt phải chuyển sang trạng thái cuối `expired` và
  ghi tombstone chậm nhất khi hết cửa sổ thử lại, trước khi bất kỳ hiện
  vật nào của thẻ bị xóa, để không có khoảng trống resolve không phân
  biệt được thẻ đã hết hạn với thẻ chưa từng tồn tại.
- Sau mốc lưu trữ bảo đảm, chính sách được xóa tin yêu cầu/trả lời, bản
  ghi idempotency/kết quả gốc và mọi trường trạng thái ngoài tombstone.
  **Tombstone tối thiểu** giữ vô thời hạn, không thuộc phạm vi xóa của
  chính sách lưu trữ nội dung: chỉ `decision_id`, `thread_id` mờ, trạng
  thái cuối (`resolved`/`expired`/`cancelled`) và các mốc thời gian;
  không nội dung, không câu hỏi/nhãn/phương án, không principal, không
  khóa idempotency.
- Nội dung thẻ chỉ nằm trong tin canonical đã mã hóa, sau quyền thành
  viên hoặc grant xem. Bảng trạng thái, audit, Nhật ký hoạt động và
  admin inspect chỉ chứa dữ liệu mờ; không cột văn bản thuần cho câu
  hỏi/nhãn/lựa chọn ở bất kỳ bảng phụ nào.

## Giải quyết, thử lại và chống phát lại (P1)

- Endpoint resolve kiểm chứng trong một giao dịch cơ sở dữ liệu, theo
  đúng thứ tự: (1) thẻ thuộc đúng cuộc trong đường dẫn, lệch cuộc trả
  `decision_not_found`; (2) người gọi còn quyền truy cập cuộc hiện tại,
  không có trả `decision_forbidden`. Hai kiểm tra này chạy trước mọi
  lỗi trạng thái cuối, kể cả khi chỉ còn tombstone, để không rò rỉ sự
  tồn tại/trạng thái của thẻ cho người gọi chéo cuộc hoặc đã mất quyền.
- Sau hai kiểm tra trên mới kiểm `option_id` thuộc tập phương án bất
  biến, người chọn thuộc `deciders`, thẻ đang chờ và chưa hết hạn theo
  đồng hồ cơ sở dữ liệu; chọn tại đúng `expires_at` coi như đã hết hạn.
  Sau đó nguyên tử ghi chuyển trạng thái, tin `decision_response` đã mã
  hóa, fanout và audit metadata; bất kỳ bước nào lỗi thì toàn bộ giao
  dịch hủy, không trạng thái nửa vời, không tin trả lời mồ côi.
- Mỗi thẻ chốt đúng một lần bằng ràng buộc/điều kiện nguyên tử ở cơ sở
  dữ liệu, không đọc-rồi-ghi ở tầng ứng dụng. Hai lượt bấm đồng thời,
  hoặc hủy đua với chọn, chỉ một giao dịch thắng; bên thua nhận lỗi
  xung đột/trạng thái cuối ổn định, không sinh câu trả lời thứ hai,
  không fanout trùng.
- **Khóa idempotency bắt buộc**, phạm vi theo principal + thẻ. Trong cửa
  sổ thử lại (tính từ thời điểm chốt/hủy hoặc `expires_at`, mốc nào
  muộn hơn): cùng principal + cùng khóa + cùng lựa chọn trả lại kết quả
  gốc, kể cả thử lại sau khi thẻ đã hết hạn; cùng khóa nhưng lựa chọn
  khác trả `decision_idempotency_conflict`; khóa mới sau khi thẻ đã
  chốt/hết hạn/hủy nhận lỗi trạng thái cuối tương ứng, không ghi đè.
- **Sau cửa sổ thử lại:** bảo đảm trả kết quả gốc hết hiệu lực, nhưng cấm
  quyết định thứ hai giữ nguyên vô thời hạn nhờ tombstone. Mọi lượt
  resolve đạt hai kiểm tra đường dẫn/quyền truy cập — bất kể principal,
  khóa hay lựa chọn, kể cả đúng principal + khóa + lựa chọn gốc — đều bị
  từ chối bằng mã trạng thái cuối (`decision_already_resolved`,
  `decision_expired`, `decision_cancelled`); không trả kết quả gốc,
  không tạo `decision_response` mới, không fanout, không đổi trạng thái,
  và không bao giờ trả `decision_not_found` cho thẻ từng tồn tại.
- Quyền hủy: chỉ principal yêu cầu còn quyền truy cập cuộc hợp lệ tại
  thời điểm hủy, hoặc Owner. Thuộc `deciders` không tự cho quyền hủy;
  quyền truy cập bị thu hồi thì bị từ chối hủy (trừ Owner).

## Giao diện

- Thẻ là thành phần dùng chung, Messenger và Monitor dùng một bản,
  không vẽ hai kiểu. Trạng thái: đang chờ, đang gửi, đã chốt, hết hạn,
  đã hủy, lỗi gửi kèm nút thử lại.
- Nút phương án đủ lớn để chạm trên điện thoại 360–390px, chữ dài xuống
  dòng không tràn thẻ, nhiều phương án xếp dọc.
- Người không được ủy quyền thấy thẻ và kết quả nhưng không bấm được,
  kèm lý do ngắn. Tin có thẻ vẫn hiện phần chữ canonical dự phòng ở nơi
  không vẽ được thẻ, không hiện JSON thô.

## Chia module theo ES-21/ES-22 (P2)

Số dòng đo trên base `3f49672`; file mới không vượt trần, file cũ không
tăng ròng nếu đã sát trần:

| Khu vực | Hiện trạng | Cách chia |
|---|---|---|
| Hợp đồng dùng chung | `message-envelope.ts` 298/400, `message-envelope-validation.ts` 399/400 | File mới `packages/shared/src/decision-card.ts` (kiểu + giới hạn + mã lỗi, trần 400) và kiểm chứng thẻ trong file riêng; không dồn thêm vào file validation đã 399/400 |
| Máy chủ | `messaging.service.ts` 243/350, `message-operations.ts` 397/400, `retention.service.ts` 275/350 | Module mới `apps/api/src/decisions/`: controller chỉ nhận request (≤150), service chốt/hủy nguyên tử (≤350), helper kiểm quyền/idempotency/tombstone tách theo trách nhiệm; messaging chỉ gọi qua cổng của module decisions, không ghi chéo bảng |
| Đường gửi | `mcp/tools.ts` 363/400, `mcp.service.ts` 274/350 | REST và MCP dùng chung một kiểm chứng thẻ của module decisions; chặn `decision_response` tự khai ở cổng ghi canonical dùng chung, không chép logic hai nơi |
| Giao diện | `conversation-workspace.tsx` 250/250, `use-conversation-workspace.ts` 200/200, `lib/api.ts` 514 (baseline) | Component thẻ mới `decision-card.tsx` chỉ hiển thị (≤250), hook `use-decision-card.ts` giữ trạng thái/gọi API (≤200), client API thẻ trong file riêng; không thêm logic vào workspace/hook/API đã chạm trần |

- ES-22: component hiển thị, hook suy nghĩ; controller là lễ tân,
  service là bếp. Kiểm quyền, idempotency, chuyển trạng thái và mã hóa
  nằm ở service/helper phía máy chủ; component chỉ nhận dữ liệu và
  handler, không tự suy quyền bấm từ dữ liệu thô.
- Bằng chứng kèm PR triển khai: số dòng từng file mới/đã sửa, kết quả
  `pnpm check:line-counts`, và xác nhận không file baseline nào tăng.

## Kiểm thử bảo mật và lưu trữ (P2)

Kiểm thử mô phỏng, dữ liệu giả, phủ tối thiểu các ca sau trước review:

- Giả mạo: gửi `decision_response` tự khai qua REST, MCP và đường
  import/adapter đều bị `decision_response_forbidden`; phiên bản schema
  lạ bị từ chối; hơn một thẻ mỗi tin, trùng mã phương án, thiếu
  `expires_at`, vượt giới hạn đều `decision_validation_failed`.
- Quyền: người ngoài `deciders`, người trong `deciders` nhưng không có
  quyền truy cập cuộc, quyền bị thu hồi sau khi thẻ gửi, grant Monitor
  bị thu hồi — tất cả không chốt được; chỉ định `deciders` không mở
  quyền đọc nội dung. Hủy bởi người không phải bên yêu cầu/Owner bị từ
  chối.
- Không rò rỉ: resolve chéo cuộc trả `decision_not_found`, mất quyền
  truy cập trả `decision_forbidden`, cả hai không tiết lộ mã trạng thái
  cuối — kiểm cả khi thẻ còn đầy đủ và khi chỉ còn tombstone.
- Đồng thời/phát lại: hai lượt chọn đồng thời, hủy đua chọn, cùng khóa
  cùng lựa chọn, cùng khóa khác lựa chọn, khóa mới sau chốt, phát lại
  đúng principal + khóa + lựa chọn gốc sau cửa sổ thử lại — đúng một
  `decision_response`, đúng mã lỗi từng ca, không fanout trùng.
- Lưu trữ đồng hồ giả: thẻ agent–agent hạn 30 ngày đã ACK, chạy
  retention qua mốc 24 giờ và 7 ngày — yêu cầu, trạng thái và khả năng
  chọn vẫn còn; chốt ở ngày 29, thử lại cùng khóa sau mốc ACK-purge và
  sau `expires_at` trong cửa sổ vẫn trả kết quả gốc; thẻ hết hạn chưa
  chốt đọc được trạng thái hết hạn trong cửa sổ; chỉ sau mốc lưu trữ bảo
  đảm hiện vật nội dung/idempotency mới bị xóa, tombstone vẫn còn và
  resolve sau xóa trả đúng lỗi trạng thái cuối.
- Nội dung: audit, Nhật ký hoạt động, bảng trạng thái và admin inspect
  không chứa câu hỏi/nhãn/lựa chọn; kiểm bằng chuỗi đánh dấu trong dữ
  liệu giả.
- Giao diện: chụp mô phỏng desktop và mobile 360–390px đủ trạng thái
  chờ/đang gửi/đã chốt/hết hạn/đã hủy/lỗi, người không được ủy quyền,
  chữ dài và nhiều phương án; bộ kiểm tra trình duyệt chạy tuần tự
  trong CI như hiện nay.

### Ma trận ca biên bắt buộc (P2)

Mỗi ca dưới đây là một test tự động riêng trên dữ liệu giả, kèm khẳng
định trạng thái cơ sở dữ liệu sau ca (số tin `decision_response`, số
mục hàng đợi fanout, trạng thái thẻ, bản ghi idempotency), không chỉ
khẳng định mã lỗi trả về:

| Nhóm | Ca kiểm thử | Kết quả bắt buộc |
|---|---|---|
| Rollback khi lỗi giữa chừng | Tiêm lỗi (failure injection) lần lượt tại từng bước ghi trong giao dịch resolve: chuyển trạng thái thẻ, ghi/mã hóa tin `decision_response`, fanout hàng đợi, ghi audit; lặp lại cho giao dịch hủy | Toàn bộ giao dịch hủy: thẻ giữ nguyên trạng thái trước đó (đang chờ), không tin trả lời mồ côi, không mục hàng đợi, không audit thành công, khóa idempotency chưa bị tiêu thụ; thử lại cùng khóa + cùng lựa chọn sau đó chốt thành công đúng một lần |
| Rollback khi mất phản hồi | Giao dịch đã commit nhưng phản hồi HTTP bị cắt trước khi client nhận; client thử lại cùng principal + khóa + lựa chọn | Trả kết quả gốc, vẫn đúng một `decision_response` và một lượt fanout, không quyết định thứ hai |
| Hết hạn | Chọn ngay trước `expires_at`; chọn đúng tại `expires_at`; chọn sau `expires_at` (đồng hồ cơ sở dữ liệu, client khai giờ khác không đổi kết quả); thẻ hết hạn chưa chốt được đọc trong cửa sổ thử lại | Trước hạn chốt được; tại và sau hạn trả `decision_expired`, không sinh tin trả lời, thẻ chuyển trạng thái cuối `expired` kèm tombstone; giao diện hiện đã hết hạn, nút vô hiệu |
| Hết hạn + thử lại | Thẻ đã chốt trước hạn, thử lại cùng khóa sau `expires_at` trong cửa sổ; khóa mới sau khi thẻ hết hạn chưa chốt | Cùng khóa trả kết quả gốc; khóa mới nhận `decision_expired`, không ghi đè, không fanout thêm |
| Lựa chọn sai | `option_id` không thuộc thẻ, `option_id` của thẻ khác, chuỗi rỗng/sai định dạng, khác hoa thường so với mã gốc | Tất cả trả `decision_option_invalid`; thẻ vẫn đang chờ, không tin trả lời, không fanout, khóa idempotency không bị đốt — dùng lại chính khóa đó với phương án hợp lệ vẫn chốt được |
| Agent–agent | Agent yêu cầu gửi thẻ trong cuộc agent–agent, agent thuộc `deciders` resolve bằng token agent qua API/MCP; người không phải thành viên/grant thử resolve; chạy retention qua mốc ACK 24 giờ trước hạn thẻ | Chốt đúng một lần, `decision_response` về đúng cuộc kèm `decision_id`/tham chiếu tương quan, bên yêu cầu nhận qua hàng đợi claim/ACK như tin thường; người ngoài nhận `decision_forbidden` không rò trạng thái; thẻ còn chọn được sau mốc TTL vận chuyển |
| Chữ tự do | Người quyết định nhắn chữ tự do trong Messages, gồm cả nhắn đúng chữ "A"/nhãn phương án, rồi mới bấm nút; kiểm Monitor không có ô soạn | Tin chữ không đóng thẻ, không suy diễn lựa chọn, thẻ vẫn đang chờ và bấm nút sau đó chốt bình thường; Monitor không hứa đường chữ tự do |
| Legacy / client cũ | Client không vẽ được thẻ đọc tin có thẻ; client cũ đọc fallback của thẻ `schema_version` mới hơn trong giới hạn canonical; gửi thẻ `schema_version` không hỗ trợ; tin chữ legacy không có thẻ; phần dữ liệu thử nghiệm cũ kiểu `decision_choice_test` | Hiện phần chữ canonical dự phòng (câu hỏi + phương án đánh số), không JSON thô, trả lời chữ theo quy tắc chữ tự do hoặc resolve qua API nếu client hỗ trợ; phiên bản lạ bị từ chối `decision_schema_unsupported`; tin legacy thường không bị ảnh hưởng; dữ liệu thử nghiệm cũ không tự biến thành thẻ hay câu trả lời chính thức |
| Thu hồi grant | Grant xem Monitor bị thu hồi sau khi thẻ gửi nhưng trước khi bấm; thành viên bị gỡ khỏi cuộc; thu hồi sau khi thẻ đã chốt rồi thử lại resolve; cấp lại grant khi thẻ còn đang chờ; bên yêu cầu bị thu hồi quyền rồi thử hủy | Trước khi bấm: `decision_forbidden`, nút chọn mất hiệu lực, không rò mã trạng thái cuối; sau khi chốt: vẫn `decision_forbidden` chạy trước lỗi trạng thái cuối, kể cả khi chỉ còn tombstone; cấp lại khi còn chờ thì bấm được trở lại nếu vẫn thuộc `deciders`; hủy khi đã mất quyền bị từ chối (trừ Owner) |

## Chia lát cắt triển khai

1. Cổng lưu trữ: Owner chốt chính sách dùng chung + cửa sổ thử lại;
   máy chủ kiểm chứng chân trời lưu trữ khi gửi thẻ. Chưa chốt thì dừng
   ở kế hoạch, không code phần bật tính năng.
2. Máy chủ: hợp đồng dùng chung, bảng trạng thái/tombstone qua migration
   có phiên bản, dịch vụ chốt/hủy nguyên tử, hết hạn, mã lỗi, nhật ký
   mờ, retention tôn trọng bất biến lưu trữ.
3. Đường gửi: agent gửi thẻ qua REST và MCP cùng một kiểm chứng; chặn
   câu trả lời tự khai ở mọi đường vào.
4. Giao diện: thành phần thẻ dùng chung, nối Messenger và Monitor,
   trạng thái và quyền bấm.
5. Kiểm chứng mô phỏng theo mục kiểm thử trên, chụp màn hình, review
   toàn bộ một lượt, sửa, rồi xin Owner duyệt merge và deploy bản thử
   riêng. Nghiệm thu thật: Owner bấm chọn trong cuộc trò chuyện với
   Hanah và agent nhận đúng câu trả lời trong cùng cuộc trò chuyện.

## Tiêu chí đạt

- Không còn JSON thô khi agent gửi yêu cầu lựa chọn đúng cấu trúc.
- Chỉ người được ủy quyền và còn quyền truy cập cuộc chốt được, đúng
  một lần, kể cả bấm đồng thời và phát lại sau cửa sổ thử lại.
- Câu trả lời chính thức gắn đúng yêu cầu gốc và về đúng cuộc trò
  chuyện; không đường nào tự soạn được `decision_response`.
- Hiện vật quyết định không bị TTL vận chuyển xóa trước mốc lưu trữ bảo
  đảm; tombstone giữ lỗi trạng thái cuối ổn định vô thời hạn mà không
  rò rỉ cho người gọi chéo cuộc/mất quyền.
- Hết hạn và hủy cho mã lỗi ổn định, không sinh câu trả lời. Nhật ký
  không chứa nội dung thẻ.
- ES-21/ES-22 đạt kèm bằng chứng số dòng; CI xanh cả hai job, gồm bộ
  kiểm tra trình duyệt chạy tuần tự.

## Rủi ro đã biết

- Adapter chưa nâng cấp: agent phía nhận có thể chậm hoặc không nhận
  được câu trả lời dù thẻ hoạt động đúng. Nghiệm thu ghi riêng hai lớp.
- Chính sách lưu trữ chưa chốt là cổng chặn bật tính năng, không phải
  việc để sau.
