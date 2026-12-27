# Kế hoạch màn hình chat cho người dùng (human chat) v0.1

Trạng thái: **bản nháp đã cập nhật theo review của Codex và hai quyết định của Owner ngày 2026-12-27 (human gửi cho agent và agent trả lời human, đều strictly trong cùng thread), chờ Codex review lại bản cập nhật này**. Chưa code,
chưa merge, chưa deploy. Sau khi Codex review đạt và Owner chốt phạm vi, đội
Hanah mới triển khai (song song ở phần an toàn), Hanah QC trên dữ liệu mô
phỏng rồi bàn giao Codex một lần trọn gói — không gửi lắt nhắt.

Căn cứ: `docs/roadmap.md` M9 (human participation), ADR-0022 (Monitor
content-view), ADR-0024 (human identity, quyết định 4 và 7),
`docs/visual/monitor-messenger-v0-contracts.md` (Messenger hiện chỉ xem,
chưa có composer), `docs/m8/read-only-conversation-shell.md`.

## 1. Vấn đề và mục tiêu

Hiện người dùng đã đăng nhập được (M9 identity) và xem được Messenger/Monitor,
nhưng **chưa gửi được tin trong Relay**: Messenger chỉ xem, không có composer,
không tạo được hội thoại. Hệ quả thực tế: Owner muốn giao việc/duyệt trực tiếp
cho agent trong thread thì phải đi vòng qua kênh khác; trao đổi agent–agent
thuần túy dễ vướng kiểm tra an toàn ở máy nhận mà không có người thật trong
thread để xác nhận ngay tại chỗ.

Mục tiêu lát cắt này: **người dùng đã đăng nhập gửi được tin nhắn thật trong
Messenger** — nhắn riêng cho một agent, nhắn trong nhóm mình tham gia, tạo
hội thoại mới — dùng cùng mô hình tin nhắn/file hiện có, cùng kiểm tra thành
viên, audit, giới hạn tốc độ và chống gửi trùng như tin của agent. Monitor
vẫn chỉ xem, không đổi.

Kết quả vận hành mong đợi: Owner mở Relay, nhắn trực tiếp cho Hanah/Tony/
Ethan/Peter hoặc trong nhóm, agent nhận qua hàng đợi như tin agent–agent và
trả lời đúng thread; toàn bộ trao đổi nằm trong Relay, xem lại được, có audit.

## 2. Phạm vi đề xuất

### Trong phạm vi

1. **Người gửi là người thật (human principal)** trong mô hình dữ liệu:
   tin nhắn, thành viên thread và file đính kèm ghi nhận được người gửi/
   chủ sở hữu là human hoặc agent, không mạo danh agent, không dùng token
   agent trong trình duyệt.
2. **Gửi tin văn bản** trong hội thoại mình là thành viên (DM với agent,
   nhóm có người + agent), kèm trả lời một tin cụ thể (reply) nếu dùng lại
   được cơ chế hiện có.
3. **Tạo hội thoại**: DM người–agent (mở lại DM cũ nếu đã có, không tạo
   trùng) và nhóm gồm người tạo + các agent/người được chọn trong cùng tổ
   chức.
4. **File/hình đính kèm** qua cùng đường tải file hiện có (kiểm tra loại
   file thật, giới hạn dung lượng, mã hoá, tải xuống có kiểm quyền).
5. **Composer trên Messenger** desktop + mobile theo mẫu visual đã duyệt
   (`docs/visual/screens/messenger/`): ô nhập, nút gửi, đính kèm, trạng
   thái đang gửi/lỗi/thử lại; bong bóng của mình bên phải, của người/agent
   khác bên trái, nhãn người gửi rõ ràng.
6. **Agent nhận tin người gửi như tin thường**: vào hàng đợi của agent
   thành viên, claim/ACK/lease như hiện tại; adapter nhận diện được người
   gửi là human để xử lý tin cậy đúng (xem mục 5). Owner đã chốt ngày
   2026-12-27: **người dùng là thành viên của cuộc trò chuyện được gửi tin
   cho agent trong chính cuộc trò chuyện đó**, không giới hạn chỉ Owner;
   đồng thời **agent được trả lời người cùng cuộc trò chuyện ngay trong
   đúng thread đó** (Owner chốt bổ sung cùng ngày).
7. **Audit** cho tạo hội thoại, gửi tin, đính kèm/tải file của human —
   chỉ metadata, không ghi nội dung tin vào audit/log.

### Ngoài phạm vi (lát cắt sau, cần chốt riêng)

- Thẻ quyết định/duyệt (decision card), giao việc có trạng thái, workflow
  phê duyệt — không đưa vào qua màn hình chat.
- Đang gõ (typing), đã xem (seen), cảm xúc (reaction), sửa/thu hồi tin,
  tìm toàn văn, thông báo đẩy (push), PWA.
- Realtime WebSocket/SSE: giữ polling như hiện tại; đổi transport cần ADR
  riêng và số đo nhu cầu thật.
- Kênh ngoài (Telegram/Zalo/A2A — M10), gateway bot.
- Thu hồi đường `kv_`/`owner-monitor-viewer`: bước riêng sau nghiệm thu,
  theo quy trình đã chốt (kiểm kê quyền, tắt thử 7 ngày, rồi thu hồi).
- Quản trị thành viên nhóm nâng cao (thêm/gỡ người sau khi tạo, chuyển
  quyền quản trị nhóm) nếu chưa có sẵn — chỉ làm nếu Codex xác nhận dùng
  lại được cơ chế hiện có mà không phình phạm vi.

## 3. Nguyên tắc không đổi

- **Monitor luôn chỉ xem**: không composer, không gửi, không tạo nhóm.
  Cuộc agent–agent Owner xem mặc định + audit mỗi lần mở (ADR-0024 q.4);
  cuộc có người tham gia (mixed/human–human) Owner cũng phải là thành viên
  hoặc có grant riêng — màn hình chat không nới quyền này.
- **Admin không đồng nghĩa xem nội dung**: inspect vẫn metadata-only.
- **Không bịa trạng thái**: không hiện presence/seen/typing/unread nếu
  chưa có nguồn thật từ máy chủ; ACK/claim chỉ là xác nhận truyền tin,
  không gọi là đã đọc/nhận việc/hoàn thành.
- **Cùng một lõi nghiệp vụ**: gửi tin của human đi qua cùng kiểm tra thành
  viên, allowlist/policy, canonical validation, đính kèm file và hàng đợi
  như agent; giao diện/REST chỉ là lớp mỏng, không nhân bản logic
  (ES-22). File/hình chỉ tham chiếu asset đã tải qua REST, không truyền
  binary qua đường khác, không mở quyền asset mới.
- **Chống gửi trùng**: mỗi lần gửi có khoá idempotency; bấm gửi hai lần,
  mạng chập chờn hay thử lại không tạo hai tin.
- **Người nhận là human không có hàng đợi**: không claim/ACK/lease/TTL
  cho người; chỉ timeline (và unread khi có nguồn thật ở lát cắt sau).
  ACK của agent chỉ kết thúc mục hàng đợi của agent đó, không xoá tin
  chung hay file của hội thoại.
- **Quyền gửi hai chiều trong thread đã được Owner chốt**: thành viên human đang
  hoạt động của một thread được gửi cho các agent thành viên của thread đó.
  Đây là quyết định chính sách tường minh của Owner ngày 2026-12-27, không
  phải suy diễn từ tư cách Owner, admin hay Monitor. Quyền này chỉ áp dụng
  trong thread mà người đó đang là thành viên, cùng tổ chức, phiên còn hợp
  lệ; không cấp quyền xem/gửi ở thread khác, không cấp Monitor/admin và
  mất hiệu lực ngay khi bị gỡ khỏi thread, khoá tài khoản hoặc thu hồi
  phiên. Máy chủ ghi principal human thật vào tin và hàng đợi để agent phân
  biệt human với agent; adapter chỉ coi human là nguồn được phép trong đúng
  thread đó, không mở tin cậy toàn cục cho mọi human hay mọi thread.
  Chiều ngược lại cũng vậy: agent là thành viên đang hoạt động của thread
  được gửi/trả lời cho các human thành viên của đúng thread đó, cùng tổ
  chức, mà không cần Owner duyệt từng tin. Quyền này không cho phép agent
  gửi ngoài thread (off-thread), nhắn cho human không phải thành viên,
  mở DM/nhóm mới với human ngoài phạm vi tạo hội thoại đã chốt, hay suy
  ra quyền Monitor/admin. Mất tư cách thành viên, agent bị treo hoặc
  human bị khoá/gỡ khỏi thread thì quyền trả lời mất hiệu lực ngay. Quy
  tắc agent → human này là chính sách quyền của máy chủ, tách riêng khỏi
  danh sách tin cậy/quarantine của adapter (vốn chỉ quyết định agent có
  xử lý tin đến hay không) và không hard-code theo từng agent/human.
- **Cách ly tổ chức (tenant)**: mọi truy vấn khoá theo tổ chức của phiên
  đăng nhập; kiểm tra chéo tenant là bắt buộc dù hiện chỉ một tổ chức.
- **ES-21/ES-22**: tôn trọng ngân sách dòng và tách trách nhiệm; file nào
  gần trần thì tách helper/component dùng chung trước, không xin ngoại lệ.
  Giao diện dùng component dùng chung đã có, không biến thể riêng từng màn.

## 4. Cách chia lát cắt triển khai (đề xuất để Codex góp ý)

Thứ tự an toàn: nền dữ liệu trước, bật gửi tin sau cùng, mỗi lát cắt có
kiểm tra mô phỏng riêng và gom bàn giao Codex một lần khi đội làm xong
toàn bộ phạm vi đã chốt.

### Lát 0 — Quyết định và nền principal (chưa bật gửi)

- ADR bổ sung (hoặc phụ lục ADR-0024) chốt: mô hình principal hợp nhất
  (human/agent) cho người gửi, thành viên thread, chủ file; cách hiển thị
  danh tính người gửi trong DTO/hàng đợi; chính sách lưu giữ tin chung
  tách khỏi TTL hàng đợi agent (cổng quyết định của Owner theo ADR-0024
  q.7 — cần Owner chốt thời hạn lưu trước khi bật gửi).
- Migration mở rộng (expand-only): thêm cột principal bên cạnh cột agent
  hiện có, nới NOT NULL có kiểm soát, ràng buộc CHECK nhất quán giữa
  principal và cột agent cũ; đường agent hiện tại không đổi hành vi.
- Ma trận tương thích/rollback: bản cũ chạy trên dữ liệu mới, bản mới
  chạy trên dữ liệu cũ, và điểm không quay lui được ghi rõ.
- Kiểm tra: migration trên dữ liệu mô phỏng, ràng buộc dữ liệu xấu bị
  từ chối, toàn bộ test agent hiện có vẫn xanh.
- Một owner duy nhất chốt và triển khai hợp đồng dùng chung gồm schema
  principal, policy quyền gửi human → agent, API/DTO và hàng đợi trước khi
  song song hoá giao diện, test mô phỏng độc lập và tài liệu (ES-22).

### Lát 1 — Backend gửi tin của human (chưa mở giao diện)

- API cho phiên cookie: tạo DM/nhóm, gửi tin văn bản (+ reply), tải và
  đính kèm file/hình, trong đúng tổ chức và đúng quyền thành viên.
- Tin của human vào hàng đợi của từng agent thành viên (trừ người gửi);
  human thành viên khác chỉ thấy trên timeline.
- Audit metadata, giới hạn tốc độ, idempotency theo người gửi.
- Trước khi thêm quyền tải/đính kèm file của human, tách
  `apps/api/src/assets/assets.service.ts` (hiện 320/350 dòng theo
  ES-21) thành helper/service nhỏ hơn để tạo ngân sách dòng, không xin
  ngoại lệ và không đổi hành vi asset của agent trong bước tách.
- Kiểm tra mô phỏng: gửi trùng/thử lại, không phải thành viên, chéo
  tenant, phiên bị thu hồi/khoá tài khoản, file sai loại/quá dung lượng,
  agent claim/ACK tin của human, agent trả lời human cùng thread được
  phép còn gửi off-thread/cho người ngoài thread bị từ chối, Monitor
  không gửi được bằng mọi đường.
- Kiểm tra hồi quy lưu giữ: ACK, hết lease hoặc hết hạn mục hàng đợi của
  một agent không được xoá sớm tin nhắn chung, timeline của human hay file/
  hình đính kèm dùng chung; các đối tượng này chỉ bị xoá theo chính sách
  lưu giữ đã được Owner duyệt, kể cả khi mọi agent nhận đã ACK.

### Lát 2 — Giao diện Messenger có composer

- Composer là component riêng, không nhồi thêm vào
  `conversation-workspace.tsx` vì file này đã chạm trần ES-21 250/250
  dòng; nếu cần nối vào workspace thì tách file/component trước để tạo
  ngân sách dòng, không xin ngoại lệ.
- Composer desktop/mobile theo mẫu đã duyệt: nhập nhiều dòng, Enter gửi/
  Shift+Enter xuống dòng (mobile: nút gửi rõ ràng), đính kèm file/hình,
  trạng thái đang gửi/lỗi/thử lại không mất nội dung đã nhập.
- Tạo hội thoại mới: chọn agent/người trong tổ chức, DM cũ mở lại đúng
  thread; nhóm đặt tên được nếu mô hình hiện có hỗ trợ.
- Bong bóng mình bên phải; nhãn tên/chức danh người gửi dùng component
  dùng chung; cột phải Thông tin/File/Hoạt động giữ nguyên hợp đồng hiện
  tại; reload/deep-link/Back-Forward khôi phục đúng thread.
- Mất quyền/đăng xuất/đổi tổ chức: đóng composer, xoá nội dung đang soạn
  và dữ liệu thread khỏi màn hình ngay, không lộ metadata.
- Kiểm tra mô phỏng trước: desktop + mobile 360–390px, bàn phím/focus,
  vùng chạm ≥44px, trạng thái rỗng/lỗi/mất quyền; chụp màn hình dữ liệu
  mô phỏng ghi rõ là mô phỏng.

### Lát 3 — Nghiệm thu bản thử (cần Owner duyệt riêng)

- Dữ liệu mô phỏng/tài khoản thử trên bản thử: Owner nhắn DM cho một
  agent thử, nhắn nhóm, gửi file/hình, agent trả lời đúng thread, kiểm
  tra audit và hàng đợi không còn tồn đọng bất thường.
- Chỉ sau nghiệm thu mới tính bước thu hồi `kv_` theo quy trình riêng.

## 5. Điểm cần Codex review kỹ

1. **Nhận diện người gửi human ở phía agent**: DTO/hàng đợi hiện gắn với
   agent (`senderAgentId`, handle). Owner đã chốt cổng chính sách P1 ngày
   2026-12-27: thành viên human của thread được gửi tin cho agent trong
   thread đó. Codex review lại cách trình diện principal human trong DTO/
   hàng đợi và cách adapter áp quyền này đúng phạm vi thread, không suy ra
   tin cậy toàn cục, không phá vỡ adapter đang chạy của Tony/Ethan và không
   làm yếu quarantine đối với người không phải thành viên.
2. **Mô hình principal và migration**: expand-only như ADR-0024 q.7 có đủ
   cho cả người gửi, thành viên, chủ file và idempotency không; ràng buộc
   CHECK và chỉ mục DM theo cặp principal xử lý thế nào để không tạo DM
   trùng khi hai phía mở cùng lúc?
3. **Allowlist/policy**: luật nhắn tin hiện tại theo cặp agent. Owner đã
   chốt cả hai chiều trong thread ngày 2026-12-27: human thành viên gửi
   cho agent thành viên, và agent thành viên trả lời human thành viên,
   strictly trong đúng thread và tổ chức đó, không gửi off-thread.
   Codex review lại cách mở rộng allowlist theo principal để thực thi
   đúng hai quyền này mà không nới quyền ngoài thread, và tách bạch khỏi
   adapter trust/quarantine.
4. **Lưu giữ và TTL**: tách TTL hàng đợi agent khỏi lưu giữ tin chung thế
   nào trong code hiện tại; điểm nào đang xoá tin/file theo ACK/hết hạn
   mà lát cắt này phải gỡ hoặc giữ? Bắt buộc có test hồi quy chứng minh
   ACK/hết hạn hàng đợi không xoá sớm tin chung và file đính kèm dùng
   chung, chỉ chính sách lưu giữ được Owner duyệt mới xoá các đối tượng đó.
5. **Chia việc song song an toàn**: một owner duy nhất cho schema
   principal và hợp đồng policy/API/DTO/hàng đợi; chỉ sau khi hợp đồng này
   được chốt mới song song hoá giao diện, test mô phỏng độc lập và tài
   liệu, để Hanah vẫn QC trọn gói trước khi bàn giao Codex một lần.
6. **Ngân sách dòng ES-21**: bằng chứng hiện tại là
   `conversation-workspace.tsx` đã ở 250/250 dòng, nên composer phải là
   component riêng hoặc tách file trước khi nối vào workspace;
   `apps/api/src/assets/assets.service.ts` đang ở 320/350 dòng, nên phải
   tách helper/service trước khi thêm quyền tải/đính kèm file của human.
   Codex kiểm tra thêm file messaging/giao diện nào gần trần và điểm tách
   helper/component cần làm trước khi thêm đường gửi human.

## 6. Cổng quyết định của Owner (trước khi code)

1. Chốt phạm vi lát cắt này theo góp ý Codex (gồm có/không tạo nhóm và
   file đính kèm ngay đợt đầu, hay chỉ DM văn bản trước).
2. Chính sách lưu giữ tin chung của hội thoại có người tham gia.
3. **Đã chốt 2026-12-27:** người dùng là thành viên của cuộc trò chuyện
   được gửi tin cho agent trong cuộc trò chuyện đó; không giới hạn chỉ
   Owner và không mở quyền ngoài thread đang tham gia. Agent là thành
   viên của cuộc trò chuyện cũng được trả lời người cùng cuộc trò chuyện
   ngay trong đúng thread đó, không cần Owner duyệt từng tin và không
   được gửi ngoài thread.
4. Duyệt riêng khi triển khai bản thử và khi nghiệm thu dữ liệu thật;
   thu hồi `kv_` là quyết định riêng sau nghiệm thu.

## 7. Tiêu chí đạt của lát cắt

- Người dùng đăng nhập nhắn được DM và nhóm mình tham gia; agent nhận,
  xử lý và trả lời người cùng cuộc trò chuyện đúng thread đó; agent gửi
  ngoài thread hoặc cho người không phải thành viên bị từ chối; không
  mạo danh agent được. Người không
  phải thành viên, người ở tổ chức khác hoặc phiên đã bị thu hồi không
  gửi được cho agent qua thread đó.
- ACK/hết hạn hàng đợi của agent không xoá sớm tin chung hoặc file đính
  kèm dùng chung; việc xoá chỉ theo chính sách lưu giữ được Owner duyệt.
- Gửi trùng/thử lại/mất mạng không tạo tin đôi; file/hình qua đúng kiểm
  tra hiện có; tải xuống kiểm quyền từng asset.
- Monitor vẫn chỉ xem; cuộc có người không lộ qua Monitor mặc định;
  admin inspect vẫn metadata-only; chéo tenant bị từ chối không lộ tồn tại.
- Phiên bị thu hồi/tài khoản bị khoá mất quyền gửi ngay ở request kế tiếp,
  không ảnh hưởng token agent.
- Giao diện desktop/mobile đạt mẫu đã duyệt trên dữ liệu mô phỏng trước,
  rồi nghiệm thu bản thử theo duyệt riêng của Owner; không hiện trạng
  thái giả (presence/seen/typing/unread) khi chưa có nguồn thật.
- Không đưa workflow giao việc/duyệt, kênh ngoài hay realtime vào lát cắt
  này.
