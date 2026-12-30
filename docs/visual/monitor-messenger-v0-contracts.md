# Monitor/Messenger — V0 contracts (visual remediation)

Trạng thái: `approved` — Owner anh Trần duyệt màn Monitor/Messenger
desktop + mobile và chốt bắt đầu triển khai, 2026-12-22. Kế hoạch
v0.2 đã được Codex APPROVE với cổng V0 này. Mẫu chuẩn:
`screens/messenger/`, `screens/monitor/`,
`screens/mobile-chat-slideover/` (export dữ liệu mô phỏng).
PWA tách vòng riêng, ngoài phạm vi vòng này.

## 1. URL canonical (mode + thread)

| Đường dẫn | Màn hình |
| --- | --- |
| `/messenger` | Messenger, danh sách |
| `/messenger/<threadId>` | Messenger, một hội thoại |
| `/monitor` | Monitor, danh sách |
| `/monitor/<threadId>` | Monitor, một hội thoại |
| `/settings/<menu>`, `/profile` | Settings / Profile (đã chốt trước) |

- `/messenger`, không phải `/messages`: `/messages` là prefix API
  Relay được nginx proxy, reload/deep-link ở đó không tới được SPA.
- Reload, deep-link, Back/Forward khôi phục đúng mode + thread.
  Chọn hội thoại push URL; auto-mở hội thoại đầu trên desktop
  replace URL; quay lại danh sách push URL gốc của mode.
- Thread không tồn tại/không có quyền: trạng thái an toàn (danh
  sách + thông báo không còn khả dụng), URL replace về gốc mode,
  không lộ metadata của thread. Mode không có quyền và đường dẫn
  lạ redirect (replace) về mode landing.
- URL chỉ chứa mode + threadId; server vẫn kiểm quyền từng request.
  Thay đổi quyền/identity xoá nội dung, trạng thái và threadId
  trên URL.

## 2. Capability theo entry/role

Cùng một UI, khác quyền; không đổi authorization.

| Entry | Messenger | Monitor | Khác |
| --- | --- | --- | --- |
| Cookie Owner | Hội thoại mình tham gia, chỉ xem (gửi tin chưa có) | Agent–agent mặc định, chỉ xem; quản lý người quan sát | Settings, Profile; không chuông (chưa có capability) |
| Cookie Admin | Như trên theo routing server | Theo grant/routing server | Settings theo role, Profile |
| Cookie Participant | Hội thoại mình tham gia, chỉ xem | Chỉ khi được cấp grant | Profile; không Settings |
| Cookie Monitor-only | Không | Hội thoại được cấp grant, chỉ xem | Profile |
| Token `kv_` viewer | Hội thoại được cấp, chỉ xem | Hội thoại được cấp grant, chỉ xem | Notifications + badge chưa đọc, tìm metadata (Directory), Profile; **không** Settings, **không** mượn cookie/admin, không quản lý người quan sát |
| Token admin `kr_` | Metadata hội thoại (không nội dung) | Không thay Monitor grant — màn hình giải thích cần viewer token | Directory, Notifications, Settings bảo mật, Profile |

- Monitor luôn chỉ đọc. Messenger người thật rỗng thật cho tới khi
  có membership/gửi tin: không composer giả, không gửi thành công giả.
- Tìm kiếm là metadata (danh bạ/hội thoại/tài liệu được thấy),
  không phải tìm toàn văn nội dung tin; nhãn UI nói rõ điều này.
- Mobile nav theo capability: mục tiêu Dashboard/Messenger/
  Monitor/Danh bạ, nhưng vòng này Dashboard/Danh bạ chưa có
  capability thật ở đường cookie nên không tạo tab trống/nút chết —
  chỉ hiện mục dùng được (Messenger/Monitor; chuông/bánh răng ở
  header khi có capability). `kv_` giữ Notifications/tìm metadata
  thật của nó và không có tab Settings chết.

## 3. Trường ẩn do thiếu nguồn uỷ quyền

Không bịa số liệu, không nút chết. Chỉ hiện khi API thật có:

- Presence (đang online), đã xem/seen: ẩn mọi entry.
- Preview tin cuối: ẩn; dòng danh sách chỉ hiện loại hội thoại +
  số thành viên thật.
- Thời gian: chỉ hiện `updatedAt` của thread từ API, nhãn truy cập
  ghi rõ "Cập nhật …"; không gọi là thời gian tin cuối.
- Unread/badge: chỉ `kv_` (nguồn notifications thật); cookie ẩn.
- Số đếm danh sách là tổng thật từ API theo filter, không phải số
  dòng đã tải.

## 4. Activity — nhãn thuần truyền tin

Chỉ hiện sự kiện Relay thật từ contract hiện hành; thiếu nguồn thì
rỗng thật. ACK/claim chỉ xác nhận truyền tin — không phải đã đọc,
nhận việc hay hoàn thành. Không dùng nhãn nhận việc/đang xử lý/
hoàn thành/checkpoint/work failure. Nhãn hiện hành (tiếng Việt):
tin vào hàng đợi truyền, tin được claim để truyền, đã xác nhận
truyền tin (ACK), tin vào dead-letter, file tải lên/đính kèm/tải
xuống, cấp/thu hồi/hết hạn quyền Monitor, audit mở Monitor, tạo
hội thoại, thêm/gỡ thành viên, cấp/thu hồi token.

## 5. Cột phải Thông tin / File / Hoạt động

- Thứ tự tab thống nhất Messenger/Monitor, desktop và slide-over
  phải trên mobile/tablet hẹp.
- File: icon theo loại + tên + dung lượng + người gửi + thời gian,
  bấm mở/tải; phạm vi ghi rõ **"File trong tối đa 50 tin đã tải
  gần nhất"** — không gọi là toàn bộ file của hội thoại.
- Thông tin: loại hội thoại, quyền của bạn, thành viên, tạo/cập
  nhật thật. Admin metadata không thấy File nội dung.

## 6. Responsive + accessibility mỗi slice

- Desktop: sidebar + danh sách + timeline + cột phải; tablet hẹp:
  cột phải thành slide-over; mobile: danh sách trước, mở hội thoại
  toàn màn, quay lại danh sách, bottom nav theo capability.
- Tabs dùng roving tabindex + phím mũi tên/Home/End; slide-over là
  dialog, Escape đóng, focus vào nút Đóng khi mở và trả focus về
  nút mở khi đóng; vùng chạm tối thiểu 44px.
- Nghiệm thu: dữ liệu mô phỏng trước deploy (keyboard/focus/
  breakpoint/mất quyền); sau deploy duyệt riêng mới kiểm tra dữ
  liệu trial thật hai đường vào, desktop/mobile, Messenger/
  Monitor, 3 tab, rỗng/lỗi/mất quyền. Không deploy, không tắt
  `kv_`, không restart watcher trong vòng này.

## 7. Mobile visual M1–M3 (2026-12-23, plan v0.2 + addendum M2)

Owner duyệt scope M1–M3; mẫu `screens/messenger/mobile/export/`,
`screens/monitor/mobile/export/`,
`screens/mobile-chat-slideover/mobile/export/`. Không đổi
authorization, không đổi URL contract, không bịa
preview/presence/seen/unread, không composer giả, không sửa
Settings/Profile trong vòng này.

### Bottom nav — biến thể capability (chốt 2026-12-21)

Đích chốt là Dashboard / Messenger / Monitor / Danh bạ (export cũ
Dashboard/Messenger/Monitor/Agents/Setting là lệch mẫu, không theo).
Chỉ mục có capability thật mới hiện; không tab trống/nút chết:

| Entry | Bottom nav mobile | Header mobile |
| --- | --- | --- |
| Cookie Owner/Admin | Messenger và/hoặc Monitor theo routing server | Bánh răng Cài đặt, avatar Profile; không chuông (chưa có capability) |
| Cookie Participant | Messenger (Monitor chỉ khi được cấp grant) | Avatar Profile; không bánh răng |
| Cookie Monitor-only | Monitor | Avatar Profile |
| Token `kv_` | Messenger, Monitor, Danh bạ (tìm metadata thật) | Chuông Notifications + badge chưa đọc thật, avatar Profile; không Settings |
| Token admin `kr_` | Messenger (metadata), Monitor (màn giải thích cần grant), Danh bạ | Chuông + badge thật, bánh răng Cài đặt, avatar Profile |

Dashboard chưa có capability thật ở mọi entry nên chưa hiện.
Hình thức theo export: icon + nhãn, pill chọn rõ, vùng chạm
≥44px, `safe-area-inset-bottom`; nav nằm trong luồng layout (không
fixed đè nội dung) nên không che hàng cuối. Màn thread mobile là
toàn màn theo `khung-chat`: ẩn header thương hiệu + bottom nav,
quay lại danh sách thì hiện lại. Một URL một nội dung: entry/
capability quyết định landing, trạng thái tải hiện rõ, không
nhấp nháy sang màn khác; khác biệt entry ghi ở bảng trên, không
sửa authorization để che.

### Search + tab lọc — phạm vi đã tải

Ô "Tìm hội thoại, agent..." lọc metadata thật của danh sách đã
tải (tên/thành viên, không dấu), nhãn giao diện ghi rõ "Tìm theo
tên/thành viên trong danh sách đã tải — không tìm nội dung tin
nhắn". Không phải tìm toàn văn, không hứa tìm toàn bộ server.
Tab lọc theo kind thật từ API (Monitor: Tất cả/Trực tiếp/Nhóm;
Messenger: Tất cả/Cá nhân/Nhóm), dạng segmented, `aria-selected`,
phím mũi tên/Home/End; không hiện số đếm trên tab. Số hội thoại ở
header là tổng thật từ API theo filter. Trạng thái search giữ khi
mở thread rồi quay lại trong cùng mode/phiên; đổi mode, entry,
identity hoặc mất quyền thì xoá. Kính lúp tìm trong thread không
hiện vì chưa có capability tìm toàn văn. Hàng hội thoại: avatar
chồng, loại + số thành viên thật, thời gian `updatedAt` rút gọn
(HH:mm / Hôm qua / ngày, nhãn "Cập nhật …", không giây); preview/
presence/seen ẩn, unread chỉ `kv_`.

### Slide-over M2 — máy trạng thái

Panel trượt từ phải (`translateX`) + backdrop fade, thời lượng
`--motion-normal` (220ms), easing `--ease-emphasized` (panel) /
`--ease-standard` (backdrop); bề rộng
`min(--right-rail-width, 92vw)` không tràn ngang 360/390/430px.
Header Quay lại + "Chi tiết hội thoại", tab segmented Thông tin /
File / Hoạt động đúng thứ tự. Máy trạng thái: đóng → đang vào →
mở → đang ra → đóng; `transitionend` chốt pha, timer dự phòng
chốt khi transition thiếu/bị tắt nên không kẹt nửa vời. Mở lại
giữa lúc đang ra thì huỷ pha ra và trượt vào lại; đóng liên tục/
Escape giữa chừng là no-op xác định; đổi breakpoint qua xl giữa
chừng huỷ animation vào cột tĩnh desktop (giữ tab/nội dung, gỡ
inert), quay xuống dưới xl áp lại modal inert. `prefers-reduced-
motion` tắt animation nhưng giữ nguyên focus/inert/Escape.
Đóng thường: chạy hiệu ứng ra xong mới gỡ inert rồi trả focus về
nút mở; trong lúc đang ra panel không nhận tương tác pointer mới.
Focus trap Tab/Shift+Tab, nền inert, Escape chỉ đóng lớp trên
cùng (viewer file, Thêm người quan sát) như PR #74.

Ngoại lệ bảo mật: mất grant, 401/403/404, đăng xuất, đổi
identity/org/mode/thread → đóng ngay không animation, xoá nội
dung/URL/preview/download đang chờ, huỷ timer/animation/inflight,
không trả focus về nút mở cũ, gỡ inert/listener khi unmount.

### Thread mobile M3

Header: quay lại danh sách, avatar (chồng nếu nhóm), tiêu đề
không cắt cụt (tối đa 2 dòng), dòng phụ gọn số thành viên, nút ⓘ
mở slide-over. Bong bóng rộng hợp lý trên mobile, tên người gửi +
giờ trong bong bóng, phân cách ngày (Hôm nay/Hôm qua/ngày).
"Chỉ xem" hiện một lần ở footer; Messenger rỗng thật, không
composer. Trạng thái rỗng/lỗi tiếng Việt cho người dùng cuối,
không thuật ngữ nội bộ. Padding đáy + safe-area để bottom nav/
footer không che nội dung.

## 8. Desktop visual D1–D4 (2026-12-23, addendum desktop + D-A/D-B)

Chuẩn là export `docs/visual/screens/{monitor,messenger}/desktop/
export/code.html` (+ tab phụ Monitor): quét toàn bộ export lấy
font/thang chữ/cột/nền/radius/spacing/trạng thái chọn/cách chia
vùng, không chỉ bố cục từ ảnh chụp.

- **D1 Token + khung:** thang chữ/cột/font desktop chỉ áp trong
  scope `[data-conversation-surface]` (Monitor/Messenger) từ
  breakpoint md (768px) trở lên; token global `:root` giữ nguyên
  thang cũ nên Settings/Profile/trang khác và mobile không đổi
  (heading Settings giữ 20/25, badge pill tổng + badge "Chỉ xem"
  chỉ hiện từ md, mobile giữ chữ đếm thường). **Font (R6,
  Owner chốt 2026-12-23): Inter dùng toàn app, một họ duy
  nhất** — self-host nội tại qua `@fontsource-variable/inter`
  (import ở `main.tsx`, woff2 subset gồm vietnamese đóng gói
  cùng app, truy xuất local, không Google Fonts/CDN runtime);
  `--font-sans`/`--font-mono` cùng stack Inter, không màn nào
  font riêng. Chỉ thang chữ/cột desktop mới scope như trên.
  Thang chữ export (title 22/28,
  17/22, 15/20; body 15/21, 13/18; label 13/18, 12/16, 12/14;
  mono 12/18). Cột: sidebar 88 (nới từ 76 của export để nhãn
  token 12/14 vừa, không hạ bề rộng dưới 900px; nhãn cắt
  `truncate` + `title` đủ chữ, `aria-label` đầy đủ) + danh
  sách 300 (md) / 340 (xl) +
  timeline + cột phải 320 từ xl; dưới xl cột phải là slide-over,
  dưới md một cột + bottom nav. Sidebar nền `#F0F3F2`, item
  hết bề ngang ×56 radius 16, icon 20 stroke 1.75, nhãn token
  12/14, gap 8, brand
  40 radius 16, đáy avatar 36 + "Hồ sơ" trên border-top; mục
  thiếu capability vẫn ẩn theo chốt, nút đăng xuất giữ dạng nút
  nhỏ có nhãn dưới khối hồ sơ.
- **D2 Danh sách + header thread:** header cột px16 pt16 pb12
  border-bottom, eyebrow 12 uppercase, title 22, badge tổng nền
  primary chữ trắng pill h24 có nhãn truy cập. Search "Tìm hội
  thoại, agent..." h40 (mobile giữ vùng chạm 44) radius 8 nền
  subtle ngay dưới header cột, giữ contract phạm vi đã tải §7;
  đổi mode/identity/mất quyền rồi quay lại không hồi sinh query
  cũ. Tab lọc nằm trên vùng segmented nền subtle radius 8
  padding 4 border, tab chọn nền trắng + shadow-sm chữ 12
  (mobile giữ min-height 44). Hàng px16 py12 items-start gap12,
  avatar chồng 36 ring, badge số thành viên, title 15/20, dòng
  phụ 12/14, selected `#DFEAE3`. Header thread h64 px20 desktop,
  avatar chồng, title 17/22, badge "Chỉ xem" radius 6 nền subtle
  border (Monitor có grant thật), subtitle 12, nút icon 40×40
  radius 8 chỉ khi có capability (không kính lúp tìm trong
  thread, không nút làm mới giả).
- **D3 Timeline + footer:** px24 py20 gap16 desktop, pill ngày
  border nền message-system chữ 12, bong bóng max 78% (nhóm
  82%) padding 16×12 radius 18 góc đuôi 6 body 15/21, tên + vai
  trò trên bong bóng, giờ dưới ngoài bong bóng, avatar 32 hai
  phía, code inline mono nền trắng border radius 6; mobile giữ
  tên/giờ trong bong bóng theo M3. Footer Monitor px20 py12:
  trái khoá + "Chế độ Chỉ xem — Monitor chỉ hiển thị hội thoại
  giữa các agent được cấp quyền."; "Audit: Đang ghi" ẩn vì chưa
  có nguồn thật. Messenger không composer giả.
- **D4 Cột phải chia vùng:** desktop tab h64 chữ 12 kèm icon,
  tab chọn gạch chân 2px primary (dưới xl giữ segmented
  slide-over). Thông tin p20: khối định danh avatar chồng 48
  căn giữa → title 17 căn giữa → dòng phụ → pill quyền nền
  success-bg; mục THÀNH VIÊN (n) uppercase, hàng avatar 36 + tên
  13 semibold + vai trò/handle 12 + nhãn Trái/Phải (chỉ cặp trực
  tiếp); khối chi tiết label–value hai đầu (Khởi tạo, Cập nhật
  cuối). File p16: tiêu đề vùng + số tệp thật, thẻ p12 radius 12
  nền canvas border, icon 36 radius 8, tên 13 semibold, meta 12;
  nhãn phạm vi 50 tin giữ nguyên. Hoạt động px12 py12: tiêu đề
  "Sự kiện Relay" + số sự kiện thật, hàng min-40 py6 px8 chia
  border, cuộn trong cột riêng. Trường mẫu thiếu nguồn (presence,
  preview tin cuối, unread cookie, Grant #, hiệu lực grant,
  Audit đang ghi) ẩn, không trình bày giả.
- **Focus trả về:** đóng slide-over thường thì trả focus trong
  effect sau khi gỡ inert, không dùng timer 0ms (timer có thể
  chạy trước khi React commit pha đóng, nút mở còn inert nên
  focus bị nuốt — lỗi timeout CI vòng trước).

- **Coarse pointer (R5):** ở mọi bề rộng, thiết bị cảm ứng
  (`pointer: coarse`) giữ vùng chạm ≥44px cho tab lọc, nút
  chi tiết/thêm người quan sát, ô tìm, lọc File, tab cột phải
  và nút đăng xuất sidebar, kể cả khi mật độ desktop md/xl thu
  nhỏ chúng; safe-area, vòng đời modal 220ms, lớp lồng nhau và
  huỷ nội dung ngay khi mất quyền giữ nguyên.
- **Bằng chứng rendered comparison (R6):** vòng sửa này không
  có live browser nên chưa có ảnh chụp so sánh rendered; bằng
  chứng thay thế là regression test khẳng định token scope,
  kích thước target coarse và side mapping. Ảnh cần chụp trước
  merge (xin Codex xác nhận có phải blocker không): Monitor +
  Messenger desktop 1280/1440, tablet cảm ứng 900, mobile
  390 (danh sách + thread + slide-over), Settings/Profile
  desktop để chứng minh không regress.
