# Kế hoạch sửa Muse adapter + Relay inbox theo hướng hai lớp (v0.1)

- Trạng thái: plan sẵn, chưa code. Đưa vào repo ngày 2026-12-25 để Codex
  review plan; logic visual Settings đã xong. Bản này đã cập nhật theo
  review của Codex: ranh giới tin cậy ở mục 3.1 và tám câu trả lời đã chốt
  ở mục 10 (thay cho câu hỏi mở).
- Ngày lập: 2026-12-24. Hướng đã chốt: anh Trần, 2026-12-24 13:53.
- Hàng đợi: sau khi Codex duyệt plan, anh Trần chốt scope rồi đội Hanah mới
  code; Codex review PR và hỗ trợ local/deploy trên máy trial, không code
  thay đội Hanah. Merge, deploy Relay, cài cho Tony, cài cho Ethan là các
  duyệt riêng. Peter để sau.
- Base code đã kiểm tra khi lập plan: checkout
  `~/workspace/projects/kanso-relay-routing-reply`, branch
  `fix/muse-adapter-routing-reply`, head `bf27c07` (đầu PR #82, nội dung đã
  merge thành main `d9ac55c` mà Tony đang chạy và đã kiểm chứng 22/22 file).
  Checkout `kanso-relay` main cục bộ (`6c39489`) cũ hơn, chưa có
  `apps/muse-adapter`, không dùng làm base. Khi bắt đầu code phải rebase/xác
  nhận lại base trên main mới nhất lúc đó.

## 1. Mục tiêu và kết quả thực tế

Sau khi sửa xong và rollout, một agent Muse chạy adapter mới trả lời được
ngay trong đúng cuộc trò chuyện đã nhận tin, direct trả direct, nhóm trả vào
nhóm, kể cả khi tin gốc là `legacy_text` và không kèm `kanso.routing`. Anh
Trần không còn phải duyệt tay ở main chat của agent chỉ để một câu xác nhận
hiện được trong nhóm như trường hợp Tony ngày 2026-12-24.

Phần báo kết quả về đúng cuộc chat Muse gốc vẫn giữ nguyên: khi tin giao
việc có `kanso.routing` hợp lệ từ sender đáng tin, hook vẫn tự mang
`origin_chat_id`/`task_id` vào câu trả lời như PR #82 đã chứng minh. Thiếu
routing chỉ làm mất địa chỉ báo cáo chi tiết, không chặn câu trả lời trong
thread.

## 2. Hiện trạng và bằng chứng

Bằng chứng thực tế ngày 2026-12-24, nhóm Hanah/Tony/Ethan trên Relay
(thread `f4417b50`):

- 13:26 Hanah gửi tin chào vào nhóm dạng `legacy_text`, không kèm
  `kanso.routing`.
- 13:27 Ethan trả lời được trong nhóm vì Ethan còn chạy hook cũ: agent tự
  gửi text thẳng vào nhóm, không cần routing.
- Tony chạy adapter mới `d9ac55c` thì không tự trả lời được. Tony chỉ xác
  nhận trong nhóm lúc 13:38, sau khi anh Trần duyệt tay ở main chat phía
  Tony; tin đó là `legacy_text`, extensions trống, tức gửi tay vòng ngoài
  cơ chế `complete` của hook. Relay không lỗi; Relay giao đúng thread Tony
  chọn gửi.
- Hàng đợi cả ba phía sạch sau test, hiển thị nhóm trên giao diện đạt. Điểm
  chưa đạt duy nhất là trả lời tự động trong nhóm bằng adapter mới.

Hiện trạng code tại base `bf27c07`:

- `apps/muse-adapter/route.py`: `reply_route()` chỉ dựng địa chỉ trả lời khi
  tin có `kanso.routing` đúng shape và sender đáng tin; địa chỉ đó là
  `to = sender handle`, tức tin riêng tới người gửi, không phải thread gốc.
  Tin không routing trả về `None`; routing sai shape hoặc sender không đáng
  tin cũng trả về `None` kèm warning.
- `apps/muse-adapter/reply_flow.py`: `complete --result replied` bắt buộc có
  journaled reply route đáng tin, thiếu là ném lỗi, không gửi, không ACK
  (fail-closed). Đây là chỗ khóa luồng chat nhóm/legacy.
- `apps/muse-adapter/send_routed.py`: payload gửi luôn kèm extensions
  `kanso.routing`; fallback legacy marker chỉ khi server từ chối đúng
  extension key. `validate_reply_route()` khóa đúng bộ key
  `{to, origin_chat_id, task_id, report_kind, inbound_report_kind}`.
- `apps/muse-adapter/claim_journal_ack.py`: claim ghi journal gồm
  `route`, `reply_route` và nguyên message; `complete` gửi reply, fsync
  `completed`, rồi mới ACK (ADR-0029). Phần này giữ nguyên.
- Relay: thread có field `kind` (`dm`/`group`, enum `ThreadKind` trong
  `apps/api/src/database/entities/thread.entity.ts`) và members, trả qua
  `get_thread`/`list_threads`. Nhưng payload inbox/claim
  (`InboxMessageDto` ở `packages/shared/src/messaging-types.ts`,
  `apps/api/src/queue/queue.types.ts`, dựng ở
  `apps/api/src/queue/queue-mappers.ts`) chỉ có `threadId`, chưa kèm kind.
  Hook muốn biết direct hay nhóm ngay lúc claim hiện phải tra `get_thread`
  thêm một lượt.
- Relay `send_message` (MCP, `apps/api/src/mcp/tools.ts`,
  `sendToRecipientInput` trong `apps/api/src/messaging/message-operations.ts`):
  `to` là handle thì find-or-create DM thread với người đó; `to` là
  `group:<thread_id>` thì gửi vào đúng thread đó. Đường gửi vào thread kiểm
  tra membership của người gửi và allowlist tới từng thành viên nhận
  (`sendMessageInput`), nhưng không kiểm tra kind của thread. Nghĩa là
  `group:<dm_thread_id>` hiện kỹ thuật vẫn chạy, nhưng đó là đường mang tên
  sai; plan không dựa vào hành vi tình cờ này.

ADR hiện có liên quan: ADR-0029 (ACK sau durable processing), ADR-0030
(hook-owned reply envelope, trạng thái Proposed trong checkout này). Danh
sách ADR tại base tới 0030.

## 3. Nguyên tắc hai lớp đã chốt

1. Lớp hội thoại thuộc Relay. Thread, kind và thành viên do server đóng dấu.
   Câu trả lời mặc định đi vào đúng thread đã nhận, direct hay nhóm, kể cả
   tin legacy. Relay kiểm tra membership và allowlist khi gửi.
2. Lớp điều phối thuộc hook Muse. Hook chỉ đánh thức, claim, journal, ACK
   và mang `kanso.routing` để báo kết quả về cuộc chat Muse gốc. Routing là
   gợi ý định tuyến báo cáo, không phải giấy phép trả lời và không phải
   authority.
3. Thiếu `kanso.routing` không chặn câu trả lời trong thread đối với sender
   đáng tin. Routing thiếu hoặc sai shape từ sender đáng tin thì bỏ routing
   kèm warning, vẫn trả lời vào thread do server đóng dấu, không mang địa
   chỉ báo cáo đó đi tiếp.
4. Fail-closed giữ ở đúng chỗ cần khóa: sender không đáng tin chỉ nhận
   disposition quarantine/reject bền và nhìn thấy được, không xử lý thực
   chất, không substantive reply, không điều hướng vào chat cục bộ/private
   route/main và không complete dạng no-effect (xem mục 3.1); gửi thất bại
   hoặc trạng thái terminal (`expired`/`dead_letter`) thì không complete,
   không ACK; ACK chỉ sau khi kết quả đã lưu bền.
5. Mention/gọi đích danh trong nhóm làm sau, ngoài phạm vi plan này. Tạm
   thời chống vòng lặp bằng quy ước vận hành: trong nhóm chỉ agent được
   giao việc mới trả lời, agent còn lại ghi nhận và hoàn tất dạng no-effect,
   không tự trả lời qua lại.

### 3.1. Ranh giới tin cậy (trust boundary, chốt theo review Codex)

Trust là thuộc tính của sender đã xác thực, không phải của nội dung tin.
Cụ thể:

- Sender không đáng tin (ngoài danh sách tin cậy cục bộ): disposition duy
  nhất là quarantine/reject có ghi nhận nhìn thấy được, không bao giờ là
  complete no-effect/silent và không bao giờ xử lý nội dung thực chất hay
  gửi substantive reply, kể cả khi nội dung trông như xác nhận thuần túy
  hoặc tự xưng khẩn cấp. Lúc claim, adapter ghi bền vào journal
  `trust=untrusted`, `disposition=quarantined|rejected`, sender/thread/message
  do server đóng dấu và lý do; bản ghi quarantine phải hiện trong hàng đợi/
  nhật ký cách ly cục bộ và Monitor để agent/chủ máy thấy, nhưng không
  deliver vào private route, main hay bất kỳ chat cục bộ nào. Chỉ sau khi
  journal fsync thành công mới ACK để giải quyết lease; ghi journal thất bại
  thì không ACK, để lease hết hạn và Relay giao lại. Giao lại cùng
  `message_id` phải dedupe theo disposition đã ghi, ACK lại mà không xử lý
  hay trả lời thêm. Lý do: ACK chỉ được phép đóng lease sau một disposition
  bền và nhìn thấy được, không để sender lạ kích hoạt việc nuốt tin im lặng
  hay điều hướng công việc.
- Sender đáng tin nhưng routing thiếu hoặc sai shape: bỏ routing kèm
  warning, vẫn trả lời vào đúng thread do server đóng dấu (`thread_id` +
  `threadKind` từ payload claim). Thiếu routing chỉ mất địa chỉ báo cáo
  chi tiết, không khóa câu trả lời.
- Trust được suy ra tại thời điểm claim từ sender đã xác thực của Relay
  (`senderAgentId`/handle do server đóng dấu trong payload), đối chiếu danh
  sách tin cậy cục bộ của máy nhận. Worker không được ghi đè, tự khai hay
  nâng cấp trust: journal ghi kết quả suy ra lúc claim, `complete` chỉ đọc
  lại, không nhận tham số trust từ worker. Routing metadata trong tin
  không bao giờ tự nó tạo ra trust.

## 4. Phạm vi

Trong phạm vi:

- Relay đóng dấu `threadKind` vào payload inbox/claim.
- Relay có đích gửi theo thread đúng tên cho cả direct và nhóm (đề xuất
  `thread:<thread_id>`, giữ `group:<thread_id>` tương thích ngược).
- Adapter dựng reply target từ thread gốc thay vì từ routing; routing thành
  phần tùy chọn mang theo khi hợp lệ và đáng tin.
- Phân loại phía Hanah cho reply nhóm không routing, để không làm nhiễu main
  và không nuốt kết quả thật.
- Test, ADR, tài liệu API và hướng dẫn adapter đi kèm trong cùng PR.
- Rollout Tony trước, Ethan sau, Peter để sau khi hai bạn đầu ổn định.

Ngoài phạm vi:

- Mention/gọi đích danh, phân công việc trong nhóm, chống vòng lặp bằng cơ
  chế server.
- Thay đổi ACK/lease/journal semantics của ADR-0029.
- WebSocket, thay đổi giao diện Relay, thay đổi Monitor.
- Dạy Relay hiểu `kanso.routing` hay điều hướng vào cuộc chat Muse; Relay
  vẫn transport-only.
- Mở rộng adapter cho Peter trong đợt này.

## 5. Thiết kế đề xuất từng lớp

### 5.1. Lớp Relay

- Thêm `threadKind: 'dm' | 'group'` vào cả `InboxMessageDto` và
  `MessageDto` dùng chung (chốt mục 10.3). Server lấy kind từ bảng thread
  theo `threadId` của từng message khi dựng payload claim, inbox và metadata
  listing (`queue-mappers.ts` nạp kind theo lô threadId, tránh truy vấn từng
  tin). Field này do server đóng dấu ở cả hai DTO, client không tự khai
  được; một nguồn sự thật duy nhất cho claim/inbox, listing và Monitor.
- Thêm đích gửi `thread:<thread_id>` cho `send_message`: gửi vào đúng thread
  bất kể direct hay nhóm, dùng lại nguyên đường `sendMessageInput` hiện có
  nên membership, allowlist, idempotency, TTL và queue rows không đổi.
  `group:<thread_id>` giữ làm alias tương thích ngược cho client cũ.
  Lý do không dùng handle cho direct: handle là find-or-create DM, còn trả
  lời phải vào đúng thread gốc đã nhận, kể cả khi sau này một cặp agent có
  nhiều DM thread.
- Cập nhật mô tả tool trong `apps/api/src/mcp/tools.ts` và tài liệu
  `docs/api/mcp.md`, `docs/api/rest.md` nếu REST có bề mặt tương ứng.
- Không migration, không đổi schema database: kind đã có sẵn ở bảng thread.

### 5.2. Lớp adapter Muse

- Đổi khái niệm journaled `reply_route` thành reply target gồm hai phần tách
  rõ: đích hội thoại `{thread_id, thread_kind}` lấy từ message gốc, và
  routing báo cáo tùy chọn `{origin_chat_id, task_id, inbound_report_kind}`
  chỉ có khi `kanso.routing` đúng shape và sender đáng tin như kiểm tra hiện
  tại trong `route.py`.
- `claim_journal_ack.py` ghi reply target vào journal lúc claim và đưa cho
  worker qua `_reply_target`; worker vẫn chỉ cung cấp nội dung và
  `report_kind` qua `complete`, không bao giờ tự chọn thread, người nhận hay
  origin.
- `reply_flow.py` bỏ cổng "không có trusted reply route thì không trả lời".
  Cổng còn lại: reply text không rỗng, reply target trong journal hợp lệ
  (thread_id đúng UUID), cấu hình gửi có mặt, gửi thành công theo kiểm tra
  strict hiện tại. Thiếu một trong các điều kiện này vẫn fail-closed, không
  complete, không ACK.
- `send_routed.py` dựng payload `to = thread:<thread_id>`; có routing thì
  kèm extensions `kanso.routing` như hiện tại và giữ fallback legacy marker
  chỉ khi server từ chối đúng extension key; không routing thì gửi canonical
  parts không extensions. Mọi reply qua `complete` đều đặt
  `replyToMessageId` bằng mã tin gốc (chốt mục 10.7) để giao diện hiện đúng
  quan hệ trả lời; fallback legacy marker chấp nhận mất field này vì đó là
  đường dự phòng khi server cũ từ chối extension key, và mất quan hệ hiển
  thị vẫn hơn mất câu trả lời.
- Tương thích journal cũ theo dual reader (chốt mục 10.6): slot đã claim
  bằng bản cũ chỉ có `reply_route` dạng `{to, origin_chat_id, ...}`.
  `complete` đọc được cả hai dạng — dạng cũ giữ nguyên hành vi trả DM như
  trước, dạng mới trả theo thread — trong một bản adapter chuyển đổi, không
  migration journal. Dual reader chỉ gỡ ở bản adapter kế tiếp sau khi xác
  nhận không còn slot claimed dạng cũ nào trên các máy đã rollout; nâng cấp
  giữa chừng không làm kẹt tin đang claimed.
- Hook prompt (`kanso-relay-hook-v2.json` và tài liệu adapter) cập nhật quy
  ước: `complete --result replied` trả vào đúng thread gốc; trong nhóm chỉ
  agent được giao việc mới trả lời, agent không được giao việc hoàn tất
  no-effect; không tự gửi tay vào nhóm vòng ngoài `complete`.
- Trust giữ nguyên ở lớp điều phối theo mục 3.1: trust suy ra lúc claim từ
  sender đã xác thực, worker không ghi đè được; `route()` phía nhận kết quả
  vẫn chỉ deliver vào chat cục bộ khi origin đã biết và sender đáng tin;
  routing giả không điều hướng được đi đâu và không làm im lặng được tin có
  nội dung việc thật. Sender không đáng tin bị khóa ở disposition
  quarantine/reject bền trong journal: `complete --result replied` và mọi
  xử lý thực chất đều bị từ chối, ACK chỉ sau fsync bản ghi cách ly nhìn
  thấy được để giải quyết lease, giao lại thì dedupe theo `message_id`.

### 5.3. Phân loại phía Hanah khi reply nhóm không routing

- Reply trong nhóm có routing hợp lệ: về đúng `origin_chat_id` như hiện tại.
- Reply trong nhóm không routing, nội dung xác nhận thuần túy từ sender đáng
  tin: silent/no-effect như quy tắc strict confirmation hiện tại, vẫn hiện
  trên Monitor. Xác nhận từ sender không đáng tin không bao giờ silent
  (mục 3.1).
- Reply trong nhóm không routing chỉ deliver về private route của agent đó
  khi đồng thời sender đáng tin và nội dung actionable (có việc/kết quả thật
  cần agent hoặc Hanah xử lý), theo registry route đã có — cuộc chat điều
  phối riêng từng agent; không có route thì reuse-or-create chat riêng của
  agent, không đổ về main và không chỉ ghi Monitor rồi bỏ đó (chốt mục
  10.5). Sender đáng tin nhưng nội dung không actionable thì silent/no-effect
  theo quy tắc xác nhận thuần túy ở trên. Sender không đáng tin không bao
  giờ vào private route hay main dù nội dung trông actionable/khẩn cấp; tin
  chỉ nằm ở disposition quarantine/reject nhìn thấy được theo mục 3.1.
  Việc khẩn hoặc cần Owner quyết từ sender đáng tin, actionable vẫn về main
  theo quy tắc urgent/owner-decision hiện tại.
- `route()` dùng `threadKind` từ payload mới để phân biệt; payload cũ chưa
  có kind thì giữ hành vi phân loại hiện tại, không suy đoán.

### 5.4. Chống vòng lặp tạm thời

Chưa có mention nên plan dựa vào quy ước vận hành cộng phân loại: chỉ agent
được giao việc mới `complete --result replied` trong nhóm; agent còn lại
nhận cùng tin nhóm thì hoàn tất no-effect sau khi ghi nhận. Phía Hanah không
tự trả lời vào nhóm để đáp lại xác nhận của agent. Nếu vòng lặp vẫn xảy ra
trong thực tế, đó là bằng chứng để đưa mention lên sớm hơn, không sửa vội
bằng logic đoán trong hook.

## 6. Slice triển khai theo thứ tự

Mỗi slice là một phần của cùng logic, gửi Codex review cùng nhau theo kỷ
luật hàng đợi; thứ tự dưới đây là thứ tự code và test trong PR, không phải
gửi Codex từng slice rời nhau.

### Slice 0 — ADR và tài liệu chốt thiết kế

- Việc: viết ADR-0031 mới (chốt mục 10.1, không sửa thẳng ADR-0030) ghi
  quyết định hai lớp và ranh giới tin cậy mục 3.1, phần nào của ADR-0030
  được thay thế (địa chỉ trả lời là thread gốc, routing thành tùy chọn),
  cập nhật trạng thái ADR-0030 thành amended/superseded một phần theo
  ADR-0031.
  Cập nhật `docs/api/mcp.md` cho `threadKind` và đích `thread:<thread_id>`.
- File dự kiến: `docs/adr/0031-*.md`, `docs/adr/0030-*.md`, `docs/api/mcp.md`,
  `CHANGELOG.md`.
- Test: không có test code; kiểm tra line-count và tính nhất quán tài liệu.

### Slice 1 — Relay đóng dấu threadKind và đích gửi theo thread

- Việc: thêm `threadKind` vào cả `InboxMessageDto` và `MessageDto`; thêm
  đích `thread:<thread_id>` cho `send_message`, giữ alias `group:`;
  membership và allowlist giữ nguyên đường kiểm tra hiện có, allowlist fail
  toàn bộ ghi rõ trong ADR/tài liệu API.
- File dự kiến: `packages/shared/src/messaging-types.ts`,
  `apps/api/src/queue/queue.types.ts`, `apps/api/src/queue/queue-mappers.ts`,
  `apps/api/src/messaging/message-operations.ts`, `apps/api/src/mcp/tools.ts`,
  test API tương ứng (`messaging.service.spec.ts`, `mcp.service.spec.ts`,
  test queue), `CHANGELOG.md`.
- Test: claim/inbox và metadata listing (`MessageDto`) direct trả
  `threadKind: dm`, nhóm trả `group`; gửi `thread:<id>` vào direct và vào
  nhóm đều vào đúng thread; người không phải thành viên bị từ chối;
  allowlist chặn bất kỳ thành viên nhận nào thì toàn bộ lần gửi thất bại
  (fail toàn bộ, không gửi một phần — chốt mục 10.8); alias `group:` còn
  chạy; idempotency replay trả duplicate, không tạo tin thứ hai.

### Slice 2 — Adapter trả lời theo thread, routing tùy chọn

- Việc: reply target từ thread gốc, routing mang theo khi hợp lệ và đáng
  tin, bỏ cổng khóa khi thiếu routing, đọc tương thích journal dạng cũ, cập
  nhật hook prompt và tài liệu adapter.
- File dự kiến: `apps/muse-adapter/route.py`, `reply_flow.py`,
  `send_routed.py`, `claim_journal_ack.py`, `kanso-relay-hook-v2.json`,
  tài liệu trong `apps/muse-adapter/`, test
  `tests/test_route.py`, `tests/test_send_routed.py`,
  `tests/test_claim_journal_ack.py`, `CHANGELOG.md`.
- Test: direct có routing trả vào đúng DM thread kèm extensions; direct
  legacy không routing trả vào đúng DM thread không extensions; nhóm có
  routing trả vào nhóm kèm extensions; nhóm legacy trả vào nhóm; routing
  thiếu/sai shape từ sender đáng tin thì bỏ routing, vẫn trả thread server
  đóng dấu, có warning; sender không đáng tin chỉ nhận disposition
  quarantine/reject ghi bền và nhìn thấy được trong journal/hàng đợi cách ly,
  ACK chỉ sau fsync để giải quyết lease, giao lại dedupe theo `message_id`,
  `complete --result replied`/xử lý thực chất/private delivery đều bị cấm,
  ghi journal thất bại thì không ACK; worker không ghi đè
  được trust đã suy ra lúc claim; dual reader đọc journal dạng cũ complete
  được như trước; mọi reply đặt `replyToMessageId` bằng mã tin gốc; gửi thất
  bại hoặc trạng thái terminal thì không complete, không ACK; replay
  complete dùng cùng effect idempotency key, không gửi trùng.

### Slice 3 — Phân loại phía Hanah cho reply nhóm

- Việc: `route()` dùng `threadKind` để phân loại reply nhóm không routing
  theo mục 5.3; payload thiếu kind giữ hành vi cũ.
- File dự kiến: `apps/muse-adapter/route.py`, `tests/test_route.py`,
  registry example nếu cần ghi rõ route điều phối riêng từng agent.
- Test: xác nhận thuần túy trong nhóm từ sender đáng tin thì silent; nội
  dung actionable trong nhóm không routing từ sender đáng tin về private
  route của agent, không về main; sender không đáng tin dù nội dung trông
  actionable/khẩn cấp vẫn không vào private route/main, không substantive
  reply, chỉ có disposition quarantine/reject nhìn thấy được và lease được
  giải quyết bằng ACK sau journal fsync; urgent/owner-decision actionable
  từ sender đáng tin trong nhóm vẫn về main; routing giả không deliver vào
  origin khai khống và không bị silent.

### Slice 4 — Nghiệm thu end-to-end trên trial và rollout

- Việc: sau merge và deploy Relay theo duyệt riêng, cài adapter mới cho Tony
  trước, test thật các ca ở mục 7 trong nhóm Hanah/Tony/Ethan và DM riêng;
  Tony ổn mới cài cho Ethan; Peter để sau, vẫn legacy trong giai đoạn này.
- Bằng chứng nghiệm thu: giờ gửi/nhận/trả lời, thread đích của từng reply,
  extensions mang theo hay không, hàng đợi pending/claimed/dead-letter trước
  và sau, không cần Owner duyệt tay ở phía agent.

## 7. Tiêu chí nghiệm thu end-to-end

1. DM có routing: Hanah giao việc DM kèm `kanso.routing`, Tony trả lời vào
   đúng DM thread, extensions giữ nguyên origin/task, kết quả về đúng cuộc
   chat điều phối của Tony, hàng đợi sạch.
2. DM legacy: Hanah gửi DM `legacy_text` không routing, Tony trả lời được
   vào đúng DM thread bằng `complete`, không cần duyệt tay.
3. Nhóm có routing: Hanah gửi vào nhóm kèm routing, agent được giao việc trả
   lời hiện trong nhóm, extensions mang theo, kết quả chi tiết vẫn về cuộc
   chat gốc.
4. Nhóm legacy: lặp lại đúng ca 2026-12-24, tin chào nhóm không routing,
   Tony trả lời tự động trong nhóm bằng `complete`, không cần anh Trần duyệt
   tay, Ethan không tự trả lời chồng nếu không được giao việc.
5. Sender không đáng tin: tin kèm routing từ sender ngoài danh sách tin
   cậy không điều hướng được vào chat cục bộ/private route/main, không được
   coi là việc tin cậy, không xử lý thực chất và không substantive reply;
   disposition quarantine/reject được ghi bền, nhìn thấy được trong journal/
   hàng đợi cách ly và Monitor, ACK chỉ sau fsync để giải quyết lease, giao
   lại dedupe theo `message_id` mà không xử lý thêm.
6. Routing giả/thiếu từ sender đáng tin: origin khai khống hoặc shape sai
   bị bỏ kèm warning, vẫn trả lời vào thread server đóng dấu, không deliver
   vào origin đó, tin có nội dung việc thật không bị silent.
7. Replay/idempotency: crash sau khi gửi reply nhưng trước complete, chạy
   lại complete với cùng effect key thì không sinh reply thứ hai.
8. ACK sau durable result: gửi reply thất bại thì không complete và không
   ACK, tin được giao lại sau lease; gửi thành công thì fsync completed rồi
   mới ACK, đúng ADR-0029.

## 8. Rủi ro và rollback

- Vòng lặp trả lời trong nhóm khi chưa có mention: giảm bằng quy ước chỉ
  agent được giao việc mới trả lời và phân loại silent cho xác nhận thuần
  túy; theo dõi hàng đợi và Monitor trong đợt rollout Tony.
- Allowlist chặn reply nhóm: đường gửi kiểm tra allowlist tới từng thành
  viên nhận, nên một thành viên ngoài allowlist làm toàn bộ reply nhóm thất
  bại (fail toàn bộ, không gửi một phần — hành vi chốt mục 10.8, ghi rõ
  trong ADR/tài liệu API) và fail-closed không ACK. Cần kiểm tra allowlist
  của Tony/Ethan với các thành viên nhóm trước rollout, không nới allowlist
  trong plan này.
- Journal cũ đang claimed lúc nâng cấp: dual reader đọc cả hai dạng reply
  target/route trong một bản adapter chuyển đổi, không migration journal;
  test riêng cho ca này.
- Thứ tự deploy: Relay trước, adapter sau. Relay mới thêm field và đích gửi
  mới nên adapter cũ vẫn chạy; adapter mới cần đích `thread:` nên không cài
  trước khi Relay trial đã deploy bản mới.
- Rollback adapter: quay về bộ file `d9ac55c` đã có backup phía agent, giữ
  nguyên journal/state; tin đã claim bằng bản mới cần complete hoặc chờ lease
  hết hạn trước khi rollback để tránh kẹt dạng journal. Rollback Relay thường
  không cần vì thay đổi cộng thêm, không phá client cũ; nếu phải rollback
  Relay thì adapter mới phải rollback trước.
- Không tuyên bố exactly-once ở bất kỳ đâu; bảo đảm vẫn là at-least-once với
  xử lý idempotent.

## 9. Cổng duyệt riêng

1. Codex duyệt plan này (logic visual Settings đã xong ngày 2026-12-25).
2. Anh Trần chốt scope sau khi có ý kiến Codex.
3. Đội Hanah code theo scope đã chốt, mở PR, Codex review toàn bộ diff tại
   exact head.
4. Anh Trần duyệt merge.
5. Anh Trần duyệt deploy Relay lên trial.
6. Anh Trần duyệt cài adapter mới cho Tony, nghiệm thu; sau đó duyệt riêng
   cho Ethan. Peter để sau, cần quyết định riêng khi mở rộng.

## 10. Tám câu trả lời đã chốt sau review Codex

Codex đã review plan và tám điểm dưới đây là quyết định chốt để code theo,
không còn là câu hỏi mở. Ranh giới tin cậy tổng quát ở mục 3.1.

1. ADR: viết ADR-0031 mới ghi quyết định hai lớp, ADR-0030 chuyển trạng
   thái amended/superseded một phần theo ADR-0031; không sửa thẳng ADR-0030.
2. Đích gửi: dùng `thread:<thread_id>` cho cả direct và nhóm, trả lời vào
   đúng thread gốc; `group:<thread_id>` giữ làm alias tương thích ngược;
   không trả direct qua handle find-or-create DM.
3. `threadKind`: thêm vào cả `InboxMessageDto` và `MessageDto` dùng chung,
   server đóng dấu ở cả hai, một nguồn sự thật cho claim/inbox, metadata
   listing và Monitor.
4. Sender không đáng tin / routing giả: sender không đáng tin chỉ nhận
   disposition quarantine/reject ghi bền trong journal và nhìn thấy được ở
   hàng đợi cách ly/Monitor; ACK chỉ sau fsync để giải quyết lease, giao lại
   dedupe theo `message_id`; cấm xử lý thực chất, substantive reply và
   private/main delivery. Sender đáng tin nhưng routing thiếu/sai thì bỏ
   routing kèm warning và vẫn trả lời vào thread server đóng dấu. Trust suy
   ra lúc claim từ sender đã xác thực, worker không ghi đè được.
5. Reply nhóm không routing: chỉ deliver về private route của agent theo
   registry khi sender đáng tin và nội dung actionable; sender đáng tin
   không actionable thì silent/no-effect, sender không đáng tin chỉ vào
   quarantine/reject nhìn thấy được, không private/main. Urgent/owner-
   decision actionable từ sender đáng tin vẫn về main.
6. Journal dạng cũ: dual reader trong một bản adapter chuyển đổi, không
   migration journal; gỡ dual reader ở bản kế tiếp sau khi xác nhận không
   còn slot claimed dạng cũ trên các máy đã rollout.
7. `replyToMessageId`: mọi reply qua `complete` đều đặt bằng mã tin gốc;
   fallback legacy marker chấp nhận mất field này.
8. Allowlist: một thành viên nhận ngoài allowlist làm toàn bộ lần gửi thất
   bại, không gửi một phần; hành vi fail toàn bộ này ghi rõ trong ADR-0031
   và tài liệu API, không nới allowlist trong đợt này.
