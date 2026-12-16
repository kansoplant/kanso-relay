# KANSO Relay — UI chốt M8

**Trạng thái:** bản chốt để triển khai/sửa M8, gom từ spec/wireframe M8, KANSO Soft Neutral v1.0 và phản hồi trực tiếp của anh Trần ngày 16/12/2026.
**Phạm vi:** giao diện web Relay cho con người tham gia và giám sát agent. M8 là read-only đối với Monitor; gửi tin/composer hoàn chỉnh thuộc M9, nhưng bố cục phải chốt ngay từ M8 để không dựng lại.

## 1. Nguyên tắc thiết kế

- Cảm hứng: **macOS, iOS và Scandinavian Minimalism**.
- Sáng, thoáng, tối giản, tinh tế, dễ đọc; ít đường kẻ, ít bóng đổ, không trang trí thừa.
- Dùng đúng **KANSO Soft Neutral v1.0** trong `color-tokens.css`; không tự đổi sang trắng/xám/đen trung tính chung chung.
- **Không dùng emoji làm icon.** Toàn bộ icon là line icon cùng một hệ, nét mảnh nhất quán, cùng kích thước thị giác, màu xám-xanh; trạng thái chọn dùng xanh KANSO.
- Component dùng chung giữa Messages và Monitor: danh sách hội thoại, bong bóng tin, tệp đính kèm, cột thông tin. Khác nhau ở logic hiển thị và quyền thao tác.
- Mật độ thông tin vừa phải như ứng dụng chat chuyên nghiệp: có preview, thời gian, trạng thái chưa đọc/hoạt động; không để khoảng trắng lớn vô nghĩa.
- Mọi trạng thái trống/lỗi/tải phải có hướng dẫn rõ, không chỉ một dòng chữ xám giữa màn hình.

## 2. Menu chính đã chốt

Sidebar chính gồm đúng 6 mục:

1. **Messages** — con người tham gia và làm việc.
2. **Monitor** — con người giám sát hoạt động agent–agent.
3. **Directory** — tìm đối tượng liên lạc.
4. **Notifications** — thông báo.
5. **Settings** — cài đặt và quản trị.
6. **Profile** — tài khoản cá nhân.

Không tách **Groups** thành mục sidebar riêng.

### Bộ lọc

- **Messages:** Tất cả / Cá nhân / Nhóm.
- **Monitor:** Tất cả / Trực tiếp / Nhóm.
- **Directory:** Humans / Agents / Departments.

### Logic phân loại

- Messages và Monitor đều có hội thoại 1-1 và nhóm.
- **Messages:** con người là thành viên; ở M9 được gửi tin và tạo nhóm làm việc theo quyền.
- **Monitor:** con người không là thành viên; chỉ xem, không gửi tin, không tạo nhóm; chỉ thấy hội thoại agent–agent được cấp quyền.
- Nhóm con người tham gia nằm ở Messages. Nhóm agent nằm ở Monitor.

## 3. Bố cục 3 cột

Màn hình hội thoại desktop dùng 3 cột:

1. **Cột danh sách hội thoại**
   - Tiêu đề khu vực, tìm kiếm, bộ lọc.
   - Avatar, tên, loại hội thoại/role, preview tin gần nhất, thời gian, badge chưa đọc, trạng thái hoạt động.
   - Mục đang chọn dùng nền `--bg-selected: #DFEAE3`.
   - Danh sách phải ổn định khi chuyển Messages ↔ Monitor rồi quay lại; không tự biến mất hoặc đổi bộ lọc bất thường.

2. **Cột timeline hội thoại**
   - Header: avatar, tên, trạng thái/role, hành động phụ bằng line icon.
   - Timeline tin nhắn, tệp/hình/video, trạng thái gửi/đã nhận/đã đọc khi có dữ liệu.
   - Messages có composer và đính kèm ở M9.
   - Monitor read-only: không có composer hoạt động; nếu hiện thanh trạng thái chỉ đọc thì phải gọn, không chiếm diện tích như ô soạn tin thật.

3. **Cột phải — bắt buộc**
   - Tab/mục: **Thông tin / Tài liệu / Hoạt động**.
   - **Thông tin:** thành viên, vai trò, loại hội thoại, quyền xem, trạng thái.
   - **Tài liệu:** file, hình, video, liên kết đã trao đổi; mở/tải theo quyền.
   - **Hoạt động:** dòng thời gian sự kiện Relay thật: tin nhắn queued/claimed/acked/dead-letter, asset uploaded/attached/downloaded, grant issued/revoked, viewer access audit, thread/member thay đổi; có thời gian và chủ thể. Nhãn Hoạt động là **sự kiện Relay thuần + chủ thể** theo dạng `<event> · <actor>` (ví dụ `Message acked · Peter`, `Asset attached · Peter`, `Monitor grant issued · Owner`, `Viewer access audited · Owner`); dòng phụ chỉ thời gian/đối tượng. Không dùng nhãn công việc/suy diễn như “nhận việc”, “duyệt kết quả”, “chia việc”, “đang dựng”, “chốt đặc tả”, “đang thực hiện”, “checkpoint” hay “hoàn thành” khi backend không có event tương ứng.
   - Cột phải là một phần của bố cục chốt, không phải tính năng trang trí có thể bỏ.

Responsive: cột phải thu thành panel trượt hoặc màn hình phụ trên màn hình hẹp; không làm mất quyền truy cập Thông tin/Tài liệu/Hoạt động.

## 4. Logic bong bóng

### Monitor 1-1

- Điều phối viên/thành viên thứ nhất cố định bên **trái**.
- Agent còn lại cố định bên **phải**.
- Ví dụ: Hanah trái, Peter phải.
- Logic trái/phải cố định theo hội thoại, không đổi theo người đang đăng nhập.
- Bong bóng trái: `--message-observer-left: #EEF1EF`.
- Bong bóng phải: `--message-observer-right: #E0EBE3`.

### Monitor nhóm

- Tất cả agent nằm bên **trái**.
- Mỗi tin có avatar, tên và role để đọc như nhật ký điều phối.
- Bong bóng nhóm: `--message-group: #EEF1EF`.

### Messages

- Con người đang đăng nhập nằm bên **phải**.
- Người/agent còn lại nằm bên **trái**.
- Bong bóng con người: `--message-outgoing: #E0EBE3`.
- Bong bóng nhận: `--message-incoming: #EEF1EF`.
- Composer, đính kèm và gửi tin thuộc M9; M8 không được giả lập gửi thành công.

## 5. Màu sắc KANSO Soft Neutral v1.0

Token chuẩn nằm ở `color-tokens.css`. Các giá trị cốt lõi:

- Primary: `#193B32`, `#285446`, `#326653`.
- Canvas: `#F7F8F7`.
- Surface: `#FFFFFF`.
- Sidebar: `#F0F3F2`.
- Selected: `#DFEAE3`.
- Text: `#24332D`, `#53645C`, `#5F6F66`.
- Incoming/group/observer-left: `#EEF1EF`.
- Outgoing/observer-right: `#E0EBE3`.
- Border: `#DDE4DF`, `#CCD6D0`.

Màn đăng nhập cũng phải dùng cùng hệ màu: nền canvas/sidebar, thẻ trắng, nút chính xanh KANSO, focus xanh KANSO. Không để màn đăng nhập trắng/xám/đen tách khỏi thương hiệu.

## 6. Icon và chi tiết thị giác

- Một hệ line icon duy nhất cho Messages, Monitor, Directory, Notifications, Settings, Profile, tìm kiếm, đính kèm, tài liệu, hoạt động, đăng xuất.
- Không dùng emoji, icon màu xanh dương lạc hệ, hoặc icon phong cách khác nhau trong cùng sidebar.
- Avatar dùng các màu sage/blue/sand/lavender/neutral trong token; chữ cái đầu rõ, không chói.
- Chấm trạng thái dùng màu semantic trong token, không dùng xanh lá tươi ngoài hệ.
- Khối code/log phải hài hòa với palette; tránh khối xanh-đen quá đậm làm lệch tổng thể, trừ khi cần tương phản đọc code và vẫn nằm trong token đã duyệt.
- Bo góc, khoảng cách, typography nhất quán; tiêu đề không quá lớn so với mật độ chat.

## 7. Đăng nhập, danh tính và quyền

### Hướng chốt

- [M8.5] Giao diện chuyển tiếp nhận token viewer được cấp. [M9] Giao diện cho con người là **đăng nhập SaaS thông thường**, bên trong vẫn là token/session.
- Một con người = một danh tính. Owner là danh tính độc lập, tách khỏi Hanah.
- [M9] Đăng nhập thành công thì hệ thống tự tạo session/token phía sau; người dùng không copy/dán `kv_`. [M8.5] chỉ dùng token viewer chuyển tiếp.
- Agent vẫn dùng token riêng, quản lý trong Settings/quản trị vì agent làm việc tự động.
- Token xem `kv_` hiện tại chỉ là cơ chế thử nghiệm/nội bộ trong giai đoạn chuyển tiếp.

### Vai trò tối thiểu

- **Owner:** cao nhất, quản trị người dùng, vai trò và quyền Monitor.
- **Admin:** quản trị trong phạm vi được Owner cấp.
- **Participant/Member:** tham gia Messages theo quyền.
- **Viewer/Monitor:** chỉ xem hội thoại được cấp quyền.

### Quản trị quyền

- Settings phải có khu vực để Owner/Admin thêm người dùng, gán vai trò, cấp/thu hồi quyền Monitor theo từng hội thoại hoặc nhóm hội thoại.
- Quyền Monitor mặc định đóng: chỉ thấy thread được cấp grant đang hiệu lực.
- Cấp, thu hồi và xem nội dung Monitor phải có audit.
- Danh tính người xem không được gắn với Hanah nếu muốn xem các DM Hanah tham gia; Monitor loại thread mà viewer là thành viên.

## 8. Trạng thái dữ liệu bắt buộc sửa

- Danh sách Messages không được lúc hiện 4 hội thoại, lúc trống 0 sau khi chuyển sang Monitor rồi quay lại.
- Bộ lọc Messages phải nhất quán: Tất cả / Cá nhân / Nhóm; không tự đổi nhãn hoặc trạng thái ngoài ý người dùng.
- Monitor phải hiện đúng các thread đã cấp grant; thread chưa cấp grant không xuất hiện.
- Khi dữ liệu đang tải, lỗi hoặc trống, giao diện phải phân biệt rõ ba trạng thái.
- Preview, thời gian và badge chưa đọc phải đồng bộ với timeline khi dữ liệu có sẵn.

## 9. Đối chiếu giao diện hiện tại ngày 16/12/2026

### Đã đạt một phần

- Sau đăng nhập, tông xanh sage/KANSO đã hiện rõ hơn.
- Có Messages và Monitor, trạng thái chọn, danh sách hội thoại và timeline chỉ đọc.
- Monitor đã vào được sau khi sửa lỗi 500 và cấp grant cho danh tính Owner độc lập.
- Bong bóng và banner read-only đã có hình hài cơ bản.

### Chưa đạt bản chốt

1. **Menu thiếu:** mới có Messages/Monitor và Sign out; thiếu Directory, Notifications, Settings, Profile.
2. **Thiếu cột phải:** chưa có Thông tin / Tài liệu / Hoạt động.
3. **Icon chưa đúng:** sidebar còn icon kiểu emoji/lạc hệ, đặc biệt đăng xuất; icon Messages/Monitor chưa cùng phong cách line icon.
4. **Màn đăng nhập lệch thương hiệu:** trắng/xám/đen, chưa dùng xanh KANSO; [M8.5] vẫn là token-transition, cần chuẩn hoá màu/trải nghiệm; [M9] mới thay bằng đăng nhập SaaS.
5. **Danh sách còn mỏng:** thiếu preview tin, thời gian, badge chưa đọc; khoảng trắng lớn.
6. **Trạng thái Messages không ổn định:** danh sách biến mất/đổi bộ lọc sau khi qua Monitor rồi quay lại.
7. **Chi tiết Monitor chưa hoàn thiện:** composer disabled chiếm diện tích; trạng thái trống thiếu hướng dẫn; khối code/chấm trạng thái còn tương phản lệch hệ.
8. **Chưa có UI quản trị quyền:** Owner chưa tự thêm người dùng, gán vai trò, cấp/thu hồi quyền Monitor trong Settings.
9. **Chưa đạt ảnh mẫu Monitor 1-1:** bố cục hiện tại là khung tối giản, chưa có độ hoàn thiện, cột hoạt động và mật độ thông tin như mẫu anh Trần đã chốt.

## 10. Thứ tự sửa đề xuất

1. Sửa ổn định state danh sách Messages/Monitor và bộ lọc.
2. Hoàn thiện shell 6 menu + bố cục 3 cột + cột phải Thông tin/Tài liệu/Hoạt động.
3. Thay toàn bộ emoji/lạc hệ bằng một hệ line icon; áp token màu cho cả đăng nhập và ứng dụng.
4. Bổ sung preview, thời gian, badge, trạng thái trống/lỗi/tải.
5. Làm Settings quản trị người dùng/vai trò/grant Monitor.
6. [M8.5] Chuẩn hoá màn token-transition; [M9] chuyển đăng nhập con người sang SaaS login. Token agent trong Settings.
7. QC trực quan bằng ảnh chụp desktop/mobile, đối chiếu ảnh mẫu Monitor 1-1 và token màu trước khi nghiệm thu.


## 11. Đặc tả thành phần dùng chung/toàn cục (shared/global components)

Nguyên tắc: **xây một bộ component dùng chung trước**, Messages và Monitor chỉ khác dữ liệu, quyền và logic căn bong bóng. Không dựng hai giao diện chat riêng rồi sửa lệch nhau. Mọi component dùng token KANSO Soft Neutral, cùng typography, spacing, bo góc, line icon và trạng thái tương tác.

### 11.1 App shell

- Khung ứng dụng gồm: sidebar điều hướng, vùng nội dung chính, panel phải khi ở màn hội thoại.
- Desktop: sidebar cố định bên trái; danh sách hội thoại, timeline và cột phải hiển thị đồng thời theo bố cục 3 cột.
- Màn hình hẹp: sidebar thu gọn thành thanh điều hướng gọn; danh sách và timeline chuyển màn hình; cột phải mở dạng panel trượt/màn hình phụ, vẫn truy cập đủ Thông tin/Tài liệu/Hoạt động.
- Header vùng nội dung nhất quán: eyebrow/tên khu vực, tiêu đề, tìm kiếm/hành động phụ, badge số lượng khi cần.
- Không để khoảng trắng chết lớn; vùng trống phải có trạng thái trống có hướng dẫn.
- Chuyển Messages ↔ Monitor ↔ Directory không làm mất state hợp lệ của danh sách, bộ lọc và hội thoại đang chọn trong từng khu vực.

### 11.2 Sidebar

- Đúng 6 mục: **Messages, Monitor, Directory, Notifications, Settings, Profile**.
- Mỗi mục gồm line icon + nhãn; trạng thái chọn dùng nền selected `#DFEAE3`, chữ/icon xanh KANSO; trạng thái thường dùng xám-xanh.
- Logo/nhận diện Relay ở đầu sidebar; tài khoản/đăng xuất ở cuối hoặc trong Profile, không dùng icon emoji.
- Badge chưa đọc/thông báo dùng cùng một kiểu badge nhỏ, màu semantic trong token.
- Tooltip/nhãn truy cập cho mọi icon khi sidebar thu gọn.
- Không tách Groups thành mục sidebar riêng.

### 11.3 Danh sách hội thoại (conversation list)

Dùng chung cho Messages và Monitor; khác nguồn dữ liệu và quyền:

- Header: tiêu đề khu vực, tìm kiếm, nút tạo mới chỉ hiện khi có quyền (Messages/M9), không hiện ở Monitor.
- Filter tabs: Messages = Tất cả/Cá nhân/Nhóm; Monitor = Tất cả/Trực tiếp/Nhóm.
- Mỗi hàng hội thoại gồm: avatar, tên, role/loại hội thoại, preview tin gần nhất, thời gian, badge chưa đọc, trạng thái hoạt động/online khi có dữ liệu.
- Hàng đang chọn dùng nền selected; hover/focus rõ nhưng nhẹ; trạng thái chưa đọc phân biệt bằng độ đậm/badge, không dùng màu chói.
- Preview phải rút gọn một dòng, không lộ nội dung ngoài quyền; Monitor chỉ hiện thread đã cấp grant.
- Danh sách ổn định khi đổi khu vực rồi quay lại; không tự đổi filter, không biến mất dữ liệu hợp lệ.
- Cuộn danh sách độc lập với timeline; giữ vị trí cuộn hợp lý khi quay lại.

### 11.4 Bong bóng tin nhắn (message bubble)

Component bong bóng dùng chung, nhận cấu hình căn trái/phải và chế độ hiển thị:

- Nội dung: văn bản, liên kết, code/log, trích dẫn/trả lời khi có, tệp đính kèm, trạng thái gửi/nhận/đọc khi dữ liệu hỗ trợ.
- Metadata: tên người gửi, role khi cần, thời gian; nhóm luôn hiện avatar + tên + role.
- Màu: incoming/group/observer-left `#EEF1EF`; outgoing/observer-right `#E0EBE3`; chữ chính `#24332D`; metadata thường `#5F6F66` (`--text-muted`), riêng metadata trên bong bóng outgoing dùng `--message-outgoing-meta: #53645C` (5.13:1 trên `#E0EBE3`; `--text-muted` chỉ đạt 4.34:1 nên không dùng trên outgoing/selected).
- Bo góc, padding, chiều rộng tối đa và khoảng cách giữa các tin nhất quán; tin liên tiếp cùng người gửi gom metadata hợp lý, không lặp avatar/tên thừa.
- Code/log dùng nền và chữ trong token đã duyệt, cuộn ngang khi dài, không phá bố cục timeline.
- **Monitor 1-1:** điều phối viên/thành viên thứ nhất trái, agent còn lại phải, cố định theo hội thoại.
- **Monitor nhóm:** tất cả agent trái, đọc như nhật ký điều phối.
- **Messages:** con người đang đăng nhập phải, người/agent còn lại trái.

### 11.5 Tệp đính kèm (attachments)

- Dùng chung cho hình, video, âm thanh, PDF, tài liệu, bảng tính, file nén và file khác.
- Thẻ đính kèm gồm: biểu tượng loại file bằng line icon hoặc thumbnail, tên file, dung lượng, loại file, trạng thái tải/mở.
- Hình/video có preview trong timeline; bấm mở xem lớn/tải xuống theo quyền.
- File lỗi, quá hạn, không còn quyền hoặc đang tải phải có trạng thái riêng, không hiện thẻ trống.
- Monitor chỉ mở/tải file thuộc thread được cấp grant; mọi lượt xem/tải nhạy cảm ghi audit theo chính sách.
- Cột Tài liệu dùng cùng thẻ đính kèm dạng danh sách/lưới gọn.

### 11.6 Cột phải: Thông tin / Tài liệu / Hoạt động

Cột phải là component bắt buộc của màn hội thoại, dùng tab nhất quán:

- **Thông tin:** avatar/tên/loại hội thoại, thành viên, role, trạng thái hoạt động, quyền của người đang xem, thời điểm tạo/cập nhật khi có.
- **Tài liệu:** toàn bộ file/hình/video/liên kết đã trao đổi, lọc theo loại khi cần, mở/tải theo quyền, trạng thái trống riêng.
- **Hoạt động:** timeline chỉ gồm sự kiện Relay thật: tin nhắn queued/claimed/acked/dead-letter, asset uploaded/attached/downloaded, grant issued/revoked, viewer access audit, thread/member thay đổi; mỗi sự kiện có line icon, chủ thể, mô tả ngắn, thời gian.
- **Hoạt động — hàng gọn kiểu SaaS, không dùng thẻ lớn:** mỗi sự kiện là một hàng tối thiểu 40px trên desktop, padding dọc 6px/ngang 8px, khoảng cách icon–nội dung 8px; line icon nhỏ 14px trong vùng 20px. Nội dung chính một dòng 13px/16px, cắt ellipsis khi dài; thời gian/trạng thái là dòng phụ 11px/14px màu muted. Hàng nền trong suốt, chỉ ngăn bằng hairline hoặc hover nhẹ; không bọc từng sự kiện trong thẻ nền xám, không khoảng trắng lớn giữa các hàng. Trên thiết bị cảm ứng, vùng bấm mở rộng tối thiểu 44px nhưng vẫn giữ mật độ chữ/icon gọn.
- Tab đang chọn rõ ràng; nội dung từng tab cuộn độc lập.
- Trên màn hình hẹp, cột phải thành panel trượt/màn hình phụ; không bỏ mất Hoạt động.

### 11.7 Avatar

- Avatar tròn dùng chung cho người, agent, nhóm và phòng ban; ảnh thật khi có, nếu không dùng chữ cái đầu trên nền sage/blue/sand/lavender/neutral trong token.
- Kích thước theo ngữ cảnh: danh sách, header, bong bóng nhóm, Directory, cột thông tin; cùng tỷ lệ và cách căn chữ.
- Chấm trạng thái hoạt động đặt nhất quán, màu semantic trong token, có nhãn truy cập.
- Avatar nhóm phân biệt được với avatar cá nhân nhưng không dùng emoji/icon lạc hệ.

### 11.8 Nút (buttons)

- Ba cấp: chính (xanh KANSO), phụ (nền trắng/sidebar, viền nhẹ), nguy hiểm (semantic danger trong token).
- Nút icon chỉ dùng line icon, có tooltip/nhãn truy cập, vùng bấm đủ lớn.
- Trạng thái hover, focus, active, disabled, loading nhất quán; loading không đổi kích thước nút.
- Hành động không có quyền thì ẩn hoặc disabled kèm lý do rõ; Monitor không hiện nút gửi/tạo nhóm như thể dùng được.

### 11.9 Ô nhập (inputs)

- Ô tìm kiếm, ô nhập văn bản, select, textarea/composer dùng cùng nền, viền, bo góc, focus xanh KANSO và trạng thái lỗi.
- Placeholder xám-xanh, nhãn rõ; lỗi hiện dưới trường nhập bằng chữ, không chỉ đổi màu.
- Tìm kiếm có nút xóa khi có nội dung; kết quả trống có trạng thái riêng.
- [M8.5] Đăng nhập chuyển tiếp bằng token viewer được cấp. [M9] Form SaaS thông thường, không bắt dán `kv_`. Token agent nằm trong Settings/quản trị.

### 11.10 Tab lọc (filter tabs)

- Dùng chung cho Messages, Monitor, Directory và cột phải.
- Tab chọn in đậm, gạch chân hoặc nền selected nhất quán; tab thường xám-xanh.
- Số lượng/badge trên tab chỉ hiện khi dữ liệu tin cậy.
- Đổi tab không làm mất dữ liệu khu vực khác; quay lại khu vực giữ tab hợp lệ đã chọn.

### 11.11 Trạng thái trống/lỗi/đang tải

Mọi danh sách, timeline, Directory, Tài liệu và Hoạt động phải phân biệt:

- **Đang tải:** skeleton hoặc chỉ báo tải gọn đúng bố cục, không nhảy layout.
- **Trống:** line icon, tiêu đề ngắn, giải thích nguyên nhân và hành động tiếp theo nếu có quyền.
- **Lỗi:** thông báo dễ hiểu, nút thử lại, không lộ stack trace/token; lỗi quyền khác lỗi mạng/hệ thống.
- **Không có quyền:** nói rõ chưa được cấp quyền và liên hệ Owner/Admin, không hiện dữ liệu một phần ngoài grant.
- Không dùng một dòng chữ xám giữa khoảng trắng lớn làm trạng thái trống duy nhất.

### 11.12 Directory: Humans / Agents / Departments

Directory là danh bạ đối tượng liên lạc, dùng chung component danh sách/thẻ:

- Tab lọc: **Humans / Agents / Departments**.
- Mỗi mục gồm avatar, tên, role/chức danh, phòng ban khi có, trạng thái hoạt động, mô tả ngắn.
- Tìm kiếm theo tên/role/phòng ban; lọc trạng thái khi cần.
- **Departments — nguồn chuẩn Agent Standard (D-05, 9 phòng ban):** `executive-management` Executive Management; `marketing-creative` Marketing & Creative; `technology-automation` Technology & Automation; `finance-accounting` Finance & Accounting; `sales-customer-service` Sales & Customer Service; `operations-supply-chain` Operations & Supply Chain; `research-business-intelligence` Research & Business Intelligence; `hr-administration` HR & Administration; `infrastructure-data-management` Infrastructure & Data Management. Seed idempotent theo mã chuẩn (chạy lại không tạo trùng, không ghi đè trạng thái kích hoạt/thành viên đã sửa); trạng thái cơ cấu approved tách khỏi activated và agent appointment; phòng ban là thuộc tính của vị trí, membership chỉ để lọc/hiển thị, không tự sinh quyền chat/Monitor/admin.
- Hành động theo quyền: mở hội thoại Messages, xem thông tin, cấp/thu hồi quyền Monitor trong Settings/quản trị, không cấp quyền ngay trong Directory nếu chưa đủ kiểm soát audit.
- Agent hiển thị rõ là agent và role chuyên môn; con người hiển thị vai trò tổ chức; phòng ban hiển thị thành viên/đầu mối khi có dữ liệu.
- Directory không thay thế Settings: quản trị người dùng, vai trò, token agent và grant Monitor nằm ở Settings.

### 11.13 Icon: line icon, không emoji

- Một hệ line icon duy nhất cho sidebar, tìm kiếm, lọc, đính kèm, tài liệu, hoạt động, thông báo, cài đặt, hồ sơ, đăng xuất và trạng thái.
- Nét mảnh, cùng độ dày thị giác, cùng kích thước quang học, màu xám-xanh; trạng thái chọn xanh KANSO.
- **Không dùng emoji làm icon**, không trộn icon màu xanh dương/lạc hệ, không dùng icon đặc và icon nét lẫn lộn trong cùng khu vực.
- Icon phải có nhãn truy cập/tooltip khi không kèm chữ.

### 11.14 Messages composer vs Monitor read-only

- **Messages:** composer ở cuối timeline gồm ô nhập, đính kèm, gửi; gửi tin hoàn chỉnh thuộc M9 và theo quyền thành viên. M8 không giả lập gửi thành công.
- **Monitor:** read-only tuyệt đối với người giám sát: không composer hoạt động, không nút gửi, không tạo nhóm, không sửa/xóa tin. Chỉ hiện banner/thanh trạng thái chỉ đọc gọn khi cần.
- Cùng timeline/bong bóng/đính kèm/cột phải; khác nhau ở quyền thao tác và logic căn bong bóng.
- Người giám sát chỉ thấy thread được cấp grant; thread mình là thành viên thuộc Messages, không xuất hiện trong Monitor theo semantics hiện tại.

## 12. Tiêu chí nghiệm thu UI M8

1. Sidebar đủ 6 mục Messages/Monitor/Directory/Notifications/Settings/Profile, một hệ line icon, không emoji.
2. Màn hội thoại desktop đủ 3 cột; cột phải có Thông tin/Tài liệu/Hoạt động và truy cập được trên màn hình hẹp.
3. Messages và Monitor dùng chung danh sách, bong bóng, đính kèm, cột phải; chỉ khác quyền và logic căn bong bóng.
4. Monitor 1-1 cố định trái/phải theo hội thoại; Monitor nhóm tất cả agent bên trái kèm avatar/tên/role; Messages con người bên phải.
5. Monitor read-only: không gửi tin, không tạo nhóm, chỉ hiện thread được cấp grant; Messages composer thuộc M9, không giả lập gửi ở M8.
6. Directory đủ Humans/Agents/Departments, tìm kiếm được, hiện role/trạng thái/phòng ban khi có.
7. Màu sắc đúng KANSO Soft Neutral ở cả đăng nhập và ứng dụng; không còn màn đăng nhập trắng/xám/đen tách hệ.
8. Danh sách có preview, thời gian, badge chưa đọc, trạng thái hoạt động khi dữ liệu có sẵn; chuyển khu vực rồi quay lại không mất danh sách/filter hợp lệ.
9. Trạng thái đang tải/trống/lỗi/không có quyền phân biệt rõ, có hướng dẫn và thử lại khi phù hợp.
10. Settings có đường quản trị người dùng, vai trò, token agent và cấp/thu hồi quyền Monitor kèm audit; [M8.5] login token-transition, [M9] đăng nhập SaaS.
11. Tab Hoạt động dùng hàng gọn kiểu SaaS theo mục 11.6: icon nhỏ, nội dung chính một dòng, thời gian phụ, khoảng cách chặt; không dùng thẻ sự kiện lớn.
12. QC trực quan desktop/mobile đối chiếu ảnh mẫu Monitor 1-1, token màu và đặc tả này trước khi nghiệm thu; không nghiệm thu chỉ bằng kiểm tra kỹ thuật.

## 13. Global design tokens và quy tắc triển khai

- Nguồn chuẩn duy nhất: `global-tokens.css`, kế thừa màu từ `color-tokens.css` (KANSO Soft Neutral v1.0).
- Bộ token gồm typography theo iOS system stack, spacing lưới 4pt, radius, shadow, border/focus ring, kích thước/nét line icon, avatar/presence, chiều rộng sidebar/danh sách/timeline/cột phải, motion và trạng thái hover/selected/active/disabled/focus/error.
- **Không inline style** cho màu, chữ, khoảng cách, bo góc, bóng, icon, motion, layout hay trạng thái. Component chỉ tiêu thụ token/CSS variable hoặc utility đã ánh xạ từ token; giá trị mới phải thêm vào `global-tokens.css` trước khi dùng.
- Không lặp lại giá trị thô ở nhiều component. Thay đổi token toàn cục phải review tác động Messages, Monitor, Directory, Settings, Profile và màn đăng nhập.
- **shadcn/ui** là nền component (React/Tailwind), tùy biến bằng token KANSO; không giữ nguyên diện mạo mặc định nếu lệch palette/phong cách đã chốt.
- **UI/UX Pro Max** là skill hỗ trợ thiết kế/review tính nhất quán, responsive, typography, spacing và trạng thái; không phải runtime dependency và không thay thế spec này.
- Icon: một hệ line icon, nét `--icon-stroke`, kích thước theo token, **không emoji**.
- Chuyển động ngắn, êm theo token motion; tôn trọng `prefers-reduced-motion`.
- Nghiệm thu bổ sung: kiểm tra không còn inline style/giá trị thô ngoài token trong component M8, trừ giá trị động thật sự như phần trăm tiến trình hoặc tọa độ tính toán.
### Avatar nhóm

- Hội thoại nhóm **không dùng một avatar chữ cái đầu duy nhất** như hội thoại cá nhân.
- Ưu tiên avatar xếp chồng của 2–3 thành viên đại diện, kèm badge số thành viên còn lại/tổng số thành viên khi phù hợp.
- Nếu chưa có ảnh thành viên, dùng line icon nhiều người (people) trong khung avatar + badge số thành viên.
- Áp dụng nhất quán ở danh sách Messages/Monitor, header timeline nhóm, cột phải và mobile; avatar từng tin nhắn vẫn là avatar cá nhân của người gửi.

## Amendment Codex review PR #26
- Login `[M8.5]` là token transition; SaaS login thuộc `[M9]`.
- Admin delegation cần ADR amendment; chưa duyệt thì chỉ Owner cấp grant/token/role.
- Activity không suy diễn từ ACK; chỉ event thật.
- Preview/Search/Documents là content boundary theo participant/grant; không lộ metadata tài liệu/snippet ngoài quyền.
- Departments seed từ Agent Standard, không tự sinh quyền.
- Breakpoint/token width và muted contrast theo `global-tokens.css`; text muted phải đạt WCAG AA cho text thường trên nền dùng thực tế.
- **Responsive không tràn ngang (đã gồm padding/border):** mọi cột `box-sizing:border-box`, chiều rộng cột đã gồm padding ngang và border của cột đó; không cộng padding/border lần nữa vào cột, nhưng phải cộng khung ngoài (padding trang + border khung app) khi kiểm tra viewport. ≥1200px: cột 76 + 340 + timeline min 420 + cột phải 320 = 1156, cộng padding trang 16×2 + border khung 1×2 = 1190 ≤ 1200. 1001–1199px: 72 + 280 + minmax(320px,1fr) + 280 = 952, cộng padding trang 12×2 + border 1×2 = 978 ≤ 1001. 901–1000px: 72 + 240 + minmax(280px,1fr) + 260 = 852, cộng 12×2 + 1×2 = 878 ≤ 901. ≤900px cột phải chuyển panel/sheet. Nội dung khả dụng tối thiểu sau padding/border trong cột: ≥1200 danh sách 340−16×2−1=307, timeline 420−26×2=368, cột phải 320−20×2−1=279; 1001–1199 danh sách 280−12×2−1=255, timeline 320−20×2=280, cột phải 280−16×2−1=247; 901–1000 danh sách 240−12×2−1=215, timeline 280−16×2=248, cột phải 260−16×2−1=227. Item con dùng `minmax(0,…)`/`min-width:0`, không `min-width` cố định lớn hơn nội dung khả dụng của cột chứa; token trong `global-tokens.css` và wireframe HTML phải khớp ở mọi breakpoint.
- [M8.5] Profile chỉ là khung hồ sơ + tùy chọn không phụ thuộc danh tính (tên hiển thị, avatar, ngôn ngữ, giao diện, thông báo). **Không** có đổi mật khẩu, quản lý phiên đăng nhập hay xác thực hai lớp (2FA) trong M8.5 — các mục đó thuộc [M9] khi có danh tính/phiên SaaS thật; không hiển thị nút/quản lý giả cho chúng.
