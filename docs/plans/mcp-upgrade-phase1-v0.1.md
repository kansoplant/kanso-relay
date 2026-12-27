# Đặc tả nâng cấp MCP đợt 1 — khép vòng đời hàng đợi cho agent

Trạng thái: ĐÃ TIẾP THU 3 góp ý của Codex, chốt phạm vi và code xong ngày 2026-12-27 (PR #101); góp ý P2 khi Codex review code (schema `text` legacy phải có ít nhất một ký tự không phải khoảng trắng, khớp validator runtime) đã sửa kèm test parity schema/runtime, chờ Codex review lại; chưa duyệt gộp, chưa duyệt triển khai, chưa duyệt chạy thử trên bản dùng thử.
Ngày soạn: 2026-12-25, sửa theo góp ý Codex ngày 2026-12-27. Người soạn: Hanah. Căn cứ: bảng đối chiếu REST và MCP ngày 2026-12-25, mã nguồn tại `main` `67834a1` (PR #99 đã gộp) và bản nháp đặc tả tại PR #100 `89c63f2e`.
Thứ tự thực hiện: đội Hanah code theo phạm vi chốt ở mục 2 (một owner cho bề mặt MCP, kiểm tra và tài liệu chạy song song theo mục 8), Hanah tự kiểm tra chất lượng trên dữ liệu mô phỏng, rồi bàn giao Codex review một lần trọn gói; anh Trần duyệt gộp và triển khai riêng, và việc chạy thử bằng dữ liệu mô phỏng trên bản dùng thử cũng cần anh Trần duyệt riêng.

## 1. Mục tiêu

Agent dùng MCP thuần phải đi hết vòng đời hàng đợi của chính mình mà không cần mượn REST qua hook: đọc hộp thư, claim tin, gia hạn lease khi xử lý lâu, ACK khi xong. Mọi công cụ mới chỉ là vỏ dịch vào cùng use-case và service mà REST đang gọi; không viết logic riêng cho MCP, không tạo hàng đợi hay trạng thái riêng. Sau đợt này MCP có 10 công cụ thay vì 8 công cụ hiện tại (bảy công cụ gốc cộng `report_disposition` của đợt hook/wake, thêm `claim_messages` và `renew_lease`).

## 2. Phạm vi đã chốt

Trong phạm vi:
- Thêm hai công cụ `claim_messages` và `renew_lease` vào MCP server hiện tại; tên công cụ đã chốt như vậy, không dùng tên ngắn `claim` hay `renew`.
- `renew_lease` chỉ gia hạn theo `batchId` như REST, không thêm lựa chọn gia hạn theo danh sách mã tin.
- Thêm `offset` cho công cụ `inbox` để phân trang sâu như REST.
- Sửa schema và mô tả của `send_message` để khớp đúng các loại part mà validator dùng chung chấp nhận, gồm text, data, file và image theo tham chiếu asset đã tải lên trước qua REST.
- Đồng bộ một nguồn sự thật cho danh sách công cụ: `MCP_TOOL_NAMES`, danh sách `tools/list` trả về, số lượng công cụ ghi trong tài liệu và kiểm tra, schema của từng công cụ và nhánh dispatch phải khớp nhau, có kiểm tra tự động giữ khớp (mục 6).
- Tách helper khỏi `mcp.service.ts` để giữ ngân sách dòng ES-21 (mục 7).
- Kiểm tra tương đương giữa REST và MCP cho các nghiệp vụ được bổ sung, chạy trên dữ liệu mô phỏng.
- Cập nhật tài liệu MCP và ghi nhận quyết định mở rộng danh sách công cụ, vì mã nguồn hiện quy định không thêm công cụ ngoài tám công cụ hiện tại nếu chưa có quyết định riêng; đặc tả này sau khi anh Trần duyệt phạm vi là quyết định đó.

Ngoài phạm vi:
- Tạo nhóm, quản lý thành viên thread, đọc lịch sử tin: để đợt 2.
- Danh bạ, hiện diện, tìm kiếm, thông báo: để đợt 3 khi có nhu cầu thật.
- Quản trị, Monitor, quản lý token: không đưa vào MCP của agent thường.
- Tải file nhị phân qua MCP, kể cả gửi nội dung file mã hoá base64 trong part: giữ ở REST, MCP chỉ nhận tham chiếu asset (mục 5).
- Cấp thêm quyền mới cho token agent, chẳng hạn quyền tải lên hay tải xuống asset qua MCP: không có trong đợt này.
- Thay đổi ngữ nghĩa claim, lease, ACK ở lõi; đợt này chỉ mở thêm con đường vào.
- Chạy thử trên bản dùng thử bằng agent thử và dữ liệu mô phỏng: cần anh Trần duyệt riêng sau khi code đạt kiểm tra, không tự chạy trong đợt code này.

## 3. Công cụ claim_messages

Đầu vào: `limit` tùy chọn, cùng giới hạn và mặc định như REST claim, tối đa 100 tin một đợt.
Hành vi: gọi cùng `QueueService.claim` như REST `POST /queue/claim`, với danh tính agent lấy từ token như các công cụ hiện tại.
Đầu ra: giữ nguyên cấu trúc REST trả về, gồm `batchId`, `leaseSeconds` (hiện 300 giây), thời điểm hết lease và danh sách tin đã claim kèm nội dung đã giải mã như `inbox`.
Quy tắc an toàn giữ nguyên như lõi hiện tại: chỉ claim được tin của chính mình, một tin chỉ thuộc một đợt claim còn hiệu lực, claim khi không có tin chờ trả danh sách rỗng chứ không lỗi.

## 4. Công cụ renew_lease

Đầu vào: `batchId` bắt buộc, đúng định dạng UUID; đây là cách gia hạn duy nhất đã chốt, agent giữ `batchId` nhận từ `claim_messages` để gia hạn.
Hành vi: gọi cùng `QueueService.renew` như REST `POST /queue/renew`. Mỗi lần gia hạn cộng thêm một chu kỳ lease tính từ thời điểm gọi, có giới hạn số lần gia hạn như lõi hiện tại.
Đầu ra: giữ nguyên cấu trúc REST, gồm danh sách đã gia hạn được và không gia hạn được; khi không gia hạn được tin nào thì trả lỗi cùng mã lỗi như REST.

## 5. Sửa inbox và send_message

`inbox` thêm `offset` tùy chọn, mặc định 0, cùng cách phân trang như REST; hành vi đọc không claim giữ nguyên. Schema công bố qua `tools/list` phải ghi `offset` cùng giới hạn như các công cụ phân trang hiện tại.

`send_message` giữ nguyên hành vi và đường xử lý hiện tại; đợt này chỉ sửa schema công bố qua `tools/list` và phần mô tả để agent biết gửi được part file và image. Part file và image trong MCP chỉ là tham chiếu tới asset đã tải lên trước qua REST, gồm `assetId`, `filename`, `mimeType`, `sizeBytes`, `sha256`, riêng image có thể kèm `width` và `height`, khớp kiểu `AssetMessagePart` dùng chung. MCP không nhận nội dung nhị phân của file, không mở đường tải lên hay tải xuống mới và không cấp thêm quyền nào cho token agent.

Tham chiếu asset đi qua đúng đường canonical mà REST đang dùng, không có đường tắt riêng cho MCP: validator dùng chung kiểm tra hình dạng tin và từng part, cổng canonical `CANONICAL_WRITES_ENABLED` giữ nguyên hiệu lực — cổng tắt thì tin canonical chứa part file hay image qua MCP bị từ chối đúng như qua REST, đợt này không đổi giá trị hay cách đọc biến này — và `attachMessageAssets` kiểm tra asset thuộc về chính người gửi, đang ở trạng thái sẵn sàng, chưa hết hạn, metadata khớp bản đã tải lên, part image phải tham chiếu asset hình ảnh và kích thước khai báo phải khớp, tối đa 10 asset trong một tin và không trùng `assetId`. Không nới lỏng bất kỳ giới hạn nào trong đợt này.

## 6. Một nguồn sự thật cho danh sách công cụ

Danh sách công cụ hiện nằm ở bốn nơi phải khớp nhau: `MCP_TOOL_NAMES` trong `packages/shared/src/constants.ts`, `MCP_TOOLS` trong `apps/api/src/mcp/tools.ts` là danh sách `tools/list` trả về, nhánh `switch` dispatch trong `apps/api/src/mcp/mcp.service.ts`, và số lượng cùng tên công cụ ghi cứng trong tài liệu và kiểm tra (`docs/api/mcp.md`, `apps/api/test/mcp-cases.ts`, `mcp.service.spec.ts`, chú thích đầu file `tools.ts` và `mcp.service.ts` — chú thích ở `mcp.service.ts` hiện còn ghi 7 công cụ, đã cũ). Thêm hai công cụ mà chỉ sửa một vài nơi sẽ làm `tools/list` hứa một đằng, dispatch chạy một nẻo.

Chốt cách giữ khớp:
- `MCP_TOOL_NAMES` thêm `claim_messages` và `renew_lease`, thành 10 tên; `MCP_TOOLS` có đúng 10 mục với tên khớp từng tên trong `MCP_TOOL_NAMES`, mỗi mục có mô tả và `inputSchema` đầy đủ, gồm `limit` của `claim_messages`, `batchId` bắt buộc của `renew_lease`, `offset` của `inbox` và các trường part file/image của `send_message` ở mục 5.
- Dispatch có nhánh xử lý cho đủ 10 tên; tên nằm trong `MCP_TOOL_NAMES` mà rơi xuống nhánh mặc định trả lỗi không tìm thấy phương thức là lỗi nghiệm thu.
- Có kiểm tra tự động so khớp ba tập tên — `MCP_TOOL_NAMES`, tên trong `MCP_TOOLS`, tên `tools/list` trả về — và số lượng công cụ suy ra từ `MCP_TOOL_NAMES.length`, không ghi cứng con số 8 hay 10 ở nơi khác; tài liệu và kiểm tra hiện ghi cứng 8 công cụ phải sửa theo trong cùng đợt.
- Schema công bố và kiểm tra đầu vào lúc chạy phải khớp nhau: trường schema khai bắt buộc thì dispatch phải đòi, giới hạn schema khai (chẳng hạn `limit` tối đa 100, `offset` không âm, `batchId` dạng UUID) thì validator dùng chung hoặc dispatch phải chặn đúng như vậy, không để schema hứa lỏng hơn hay chặt hơn hành vi thật.

## 7. Ngân sách dòng ES-21 và tách helper

`apps/api/src/mcp/mcp.service.ts` hiện có 299 dòng nội dung, 309 dòng theo cách đếm của bộ kiểm tra ES-21, trên trần 350 dòng cho service, tức còn 41 dòng. Thêm hai nhánh dispatch, `offset` cho `inbox` và kiểm tra đầu vào của chúng sẽ ăn gần hết phần còn lại và không chừa chỗ cho sửa lỗi sau review, nên chốt tách helper ngay trong đợt này thay vì xin ngoại lệ hay ghi thêm baseline.

Cách tách: chuyển các hàm phụ trợ kiểm tra tham số và đóng gói kết quả (`requireString`, `requireUuid`, `optionalInt`, `requireStringArray`, `optionalEnum`, `okResult`, `errorResult`) sang một file helper riêng trong `apps/api/src/mcp/`, để `mcp.service.ts` chỉ giữ dựng server và dispatch. File helper và `tools.ts` (hiện 188 dòng, sẽ dài thêm vì hai schema mới và schema part của `send_message`) đều phải nằm trong trần module dùng chung 400 dòng của ES-21; nếu `tools.ts` phình quá thì tách schema của `send_message` sang file riêng thay vì nén schema cho ngắn. Điều kiện nghiệm thu gồm `pnpm check:line-counts` đạt mà không thêm ngoại lệ mới.

## 8. Phân công: một owner bề mặt MCP, kiểm tra và tài liệu song song

Bề mặt MCP có một owner duy nhất trong đợt này: một worker giữ `MCP_TOOL_NAMES`, `tools.ts`, `mcp.service.ts` cùng file helper tách ra, trên một nhánh và một worktree riêng. Không chia bề mặt này cho nhiều worker sửa song song, vì danh sách công cụ, schema và dispatch phải khớp nhau theo mục 6 và ngân sách dòng theo mục 7; hai người cùng sửa sẽ trôi khớp và đụng nhau ở đúng các file đó.

Kiểm tra và tài liệu chạy song song với owner bề mặt, dựa trên hợp đồng đã chốt trong đặc tả này — tên công cụ, đầu vào, đầu ra, mã lỗi — chứ không chờ code xong mới bắt đầu: phần kiểm tra viết kiểm tra đơn vị, kiểm tra so khớp danh sách công cụ và kiểm tra tương đương REST/MCP; phần tài liệu sửa `docs/api/mcp.md` lên 10 công cụ và ghi nhận quyết định mở rộng danh sách. Hai phần này không sửa các file thuộc bề mặt MCP; nếu hợp đồng phải đổi giữa chừng thì dừng và báo Hanah chốt lại, không tự đổi theo code đang viết.

Thứ tự khép đợt: owner bề mặt hoàn thành, kiểm tra và tài liệu khớp với head cuối, Hanah kiểm tra chất lượng trên dữ liệu mô phỏng (mục 10), rồi bàn giao Codex review một lần trọn gói với toàn bộ diff tại đúng head đó, không gửi lẻ từng phần. Anh Trần duyệt gộp và triển khai riêng sau review.

## 9. Xác thực, phân quyền và lỗi

Dùng chính token agent như tám công cụ hiện tại; token quản trị vẫn chỉ dùng được `whoami`, hai công cụ mới trả lỗi cấm như các công cụ nhắn tin khác.
Lỗi nghiệp vụ trả cùng mã lỗi như REST, đóng gói theo cách MCP hiện tại; lỗi giao thức giữ nguyên cách xử lý của SDK.
Giới hạn tần suất áp dụng như các công cụ hiện tại, không tạo hạn mức riêng.

## 10. Kiểm tra và nghiệm thu

- Kiểm tra đơn vị cho hai công cụ mới: đầu vào hợp lệ, đầu vào sai định dạng, token quản trị bị cấm, claim khi hộp thư trống, gia hạn đợt không tồn tại và gia hạn vượt giới hạn.
- Kiểm tra so khớp danh sách công cụ theo mục 6: ba tập tên bằng nhau, đủ 10 công cụ, mỗi công cụ trong danh sách đều dispatch được và có schema.
- Kiểm tra `inbox` phân trang bằng `offset` cho kết quả khớp REST trên cùng dữ liệu mô phỏng.
- Kiểm tra part file và image qua `send_message`: asset sẵn sàng của chính người gửi thì gửi và gắn được; asset của agent khác, chưa sẵn sàng, đã hết hạn, metadata không khớp, trùng `assetId` hoặc quá 10 asset thì bị từ chối như qua REST; khi `CANONICAL_WRITES_ENABLED` tắt, tin canonical chứa part file hay image qua MCP bị từ chối đúng như qua REST.
- Kiểm tra tương đương: cùng một kịch bản claim, gia hạn, ACK chạy qua REST và qua MCP cho cùng trạng thái hàng đợi và cùng mã lỗi.
- Kiểm tra hồi quy tám công cụ hiện tại không đổi hành vi, cùng `pnpm lint`, `pnpm build`, `pnpm test` và `pnpm check:line-counts` đều đạt.
- Toàn bộ kiểm tra trên chạy bằng dữ liệu mô phỏng. Nghiệm thu trên bản dùng thử bằng agent thử và dữ liệu mô phỏng là bước riêng, chỉ chạy khi anh Trần duyệt riêng; kết quả kiểm tra mô phỏng không tự nó cho phép chạy trên bản dùng thử.

## 11. Rủi ro và cách giảm

Rủi ro chính là hai đường trôi logic khỏi nhau; cách giảm là công cụ mới chỉ gọi service dùng chung, kiểm tra dữ liệu bằng schema và validator dùng chung, và kiểm tra tương đương nằm trong điều kiện nghiệm thu.
Rủi ro thứ hai là danh sách công cụ trôi khớp giữa các nơi ghi; cách giảm là một owner duy nhất cho bề mặt MCP và kiểm tra so khớp tự động ở mục 6.
Rủi ro thứ ba là agent claim rồi bỏ dở làm tin kẹt tới hết lease; đây là ngữ nghĩa hiện tại của lõi, không đổi trong đợt này, và `renew_lease` giúp agent xử lý lâu giữ được tin thay vì mất lease giữa chừng.

## 12. Quyết định đã chốt và việc chờ duyệt riêng

Đã chốt trong đặc tả này: tên công cụ `claim_messages` và `renew_lease`; gia hạn chỉ theo `batchId`; part file và image chỉ là tham chiếu asset qua đường canonical hiện tại, không nhị phân, không quyền mới, giữ nguyên `CANONICAL_WRITES_ENABLED`; một owner cho bề mặt MCP, kiểm tra và tài liệu song song; Hanah kiểm tra trên dữ liệu mô phỏng rồi bàn giao Codex review một lần trọn gói.

Chờ anh Trần duyệt riêng, không nằm trong phạm vi tự chạy của đợt code: gộp vào `main`, triển khai lên bản dùng thử, và chạy thử trên bản dùng thử bằng agent thử với dữ liệu mô phỏng.
