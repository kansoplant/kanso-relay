# Khung app dùng chung — slice S1 (Settings/Profile visual)

Căn cứ: kế hoạch sửa visual Settings/Profile v0.6 (24/12/2026), mục
Chốt 2/5/6, mục 0, mục 5 và slice S1; code export tại
`docs/visual/screens/settings/{desktop,mobile}/export/`,
`docs/visual/screens/profile/{desktop,mobile}/export/` và
`docs/visual/screens/messenger/mobile/export/`. Một font Inter tự
host toàn app (S0), không Google Fonts/CDN.

## Ba shell và route sống

| Shell | Route sống | Menu bottom mobile |
| --- | --- | --- |
| (a) Human cookie-session (`HumanWorkspace`) | `/messenger[/<id>]`, `/monitor[/<id>]`, `/settings/<menu>`, `/profile` | Dashboard + Danh bạ là placeholder "Sắp có"; Messenger/Monitor thật theo capability, thiếu capability thì placeholder |
| (b) Token `kv_` viewer (`ViewerWorkspace`) | `/messenger[/<id>]`, `/monitor[/<id>]`, `/directory`, `/notifications`, `/profile` | Dashboard placeholder; Messenger/Monitor/Danh bạ thật; không có Settings |
| (c) Dashboard/admin cũ (`AppShell`) | `/messenger[/<id>]`, `/monitor`, `/directory`, `/notifications`, `/settings`, `/profile` | Dashboard placeholder; Messenger/Monitor/Danh bạ thật |

Cả ba shell dùng một `AppShellFrame`: desktop giữ sidebar như cũ,
mobile header nổi + menu bottom nổi, màn hình chỉ render outlet.
Chuông chỉ hiện khi có capability thông báo thật (shell b/c);
cookie-session chưa có nên chuông ẩn, không nút chết. Settings vào
bằng bánh răng trên header mobile (Owner/Admin), Profile bằng avatar.

## Thông số khung mobile (mục 0)

- Menu bottom: viên thuốc nổi, cách mép trái/phải 12px, cách mép
  dưới `12px + safe-area-inset-bottom`, cao tối thiểu 64px (được cao
  thêm ở zoom/phóng chữ 200% để nhãn "Sắp có" không bị cắt), bo
  32px, nền trắng mờ 85% (token `--bg-surface-translucent`,
  color-mix — Tailwind không áp được opacity modifier lên
  `bg-[var(--bg-surface)]/85`) + backdrop blur 16px, viền 1px,
  bóng nhẹ; chiều cao thật đo bằng ResizeObserver ghi vào
  `--mobile-menu-height` (fallback 64px) để mọi offset xếp trên
  menu đi theo chiều cao thật ở zoom chữ 200%, không cố định 64px;
  bốn mục chia đều, vùng chạm ≥44×56px, icon 22px, chữ 11/14 cách
  icon 2px, mục đang chọn viên nền selected bo 24px, nhãn "Sắp có"
  12/14 màu `--text-secondary` (≥4.5:1 trên nền trắng mờ của theme
  sáng duy nhất hiện có; không dim bằng opacity).
- Placeholder: luôn hiện đủ bốn mục ở mọi shell/capability, nằm
  trong thứ tự Tab, `aria-disabled="true"` (không dùng `disabled`),
  `aria-label` dạng "Dashboard, sắp có, chưa mở"; chạm/Enter/Space
  hiện toast "Mục này sắp có, chưa mở" đồng thời ghi vào vùng
  `aria-live="polite"` (role=status), không cướp focus, không số
  giả/badge giả.
- Header mobile: nổi, đệm trên `8px + safe-area-inset-top`, cách
  mép 12px, vùng header 56px, nút tròn 44×44 nền trắng mờ 85% +
  blur; outlet đệm đầu ≥ header + safe-area + 8px, đệm cuối ≥
  `--mobile-menu-height` + 12 + safe-area + 16px,
  `scroll-padding-bottom` bằng đệm cuối.
- Chat: không composer (chốt 5); footer read-only là viên riêng
  phía trên menu (cách menu 8px, cao tối thiểu 44px, bo 22px, cách
  mép 12px, nền subtle, chữ 12/16 "Chỉ xem — chưa gửi tin được từ
  giao diện này"); đệm cuối timeline =
  `12 + safe-area + var(--mobile-menu-height) + 8 +
  var(--readonly-footer-height) + 16` (footer cũng đo thật,
  fallback 44px; toast cách menu theo cùng biến chiều cao menu),
  kèm `scroll-padding-bottom`
  cùng công thức. Thứ tự lớp: nội dung 0 < header 30 < footer 40 <
  menu 50 < toast 60 < dialog/khóa phiên 70+.

## Settings/Profile trong khung

- Header trang desktop: thanh trắng px24 py16, trong max-w1280,
  tiêu đề 22/28/600 + mô tả 13/18; chuông 40×40 chỉ khi có
  capability thông báo thật. Áp cho Settings ("Cài đặt tổ chức") và
  Profile ("Hồ sơ cá nhân"); nội dung Profile vẫn là slice S4.
- Menu Settings desktop: cột 240px p16, mục cao 32px, footer mono
  route hiện tại sau border-top, không tiêu đề trong cột.
- Nội dung Settings: p24 desktop, max-w1600 căn trái (Thành viên/
  Agent/Bảo mật/Nhật ký; Owner 25/12/2026 — màn 24 inch 1920px
  cột nội dung còn ~1556px sau sidebar app 76 + menu 240 + đệm
  48, trần 1040 cũ dư ~516px bên phải), lưới 2 cột từ lg.
- Chi tiết thành viên và chi tiết agent/mã: cùng một modal
  max-w672 căn giữa từ sm, bottom sheet trượt lên dưới sm
  (Owner 25/12/2026) — bỏ slide-over phải của thành viên và
  thẻ bung dưới danh sách của agent. Dialog lồng nhau (xác
  nhận/step-up trên modal chi tiết): Escape/Tab chỉ tác động
  lớp trên cùng. Ghi chú phụ (lý do cấp quyền cạnh thread)
  nằm trong tooltip dùng chung, hiện khi hover/focus/chạm,
  không hiện thẳng làm chật hàng.
- Tên agent và chức danh tách riêng (Owner 25/12/2026): form
  tạo agent có trường Chức danh riêng, danh sách/modal chi
  tiết hiện tên gọn + chức danh dòng phụ, header/chat chỉ
  hiện tên gọn. (2026-12-26: header + danh sách cuộc chat
  hiện thêm chức danh dòng phụ nhỏ, bong bóng chat vẫn tên
  gọn — `agent-name-title-lines.md`.) UI trước trên dữ liệu hiện có — chưa có cột
  `title`, chức danh vẫn lưu trong `displayName` dạng
  "Tên — Chức danh" rồi tách ra khi hiển thị. Phạm vi
  backend còn lại: cột `agents.title` + migration, DTO
  tạo/sửa agent, projection Settings/whoami/directory/thread
  và backfill tách display name hiện có.
- Settings mobile: thẻ hồ sơ r12 p16 (avatar 44, tên 15/20, badge
  vai trò, email, chevron) mở Profile; nhãn nhóm "Tổ chức & quản
  trị"; thẻ gom nhóm divider, hàng min-h56 px16 py12, icon-box
  36×36 r8, tiêu đề 12/16/500, mô tả 13/18, chevron 16. Mô tả là
  chữ capability thật, không số đếm mô phỏng của export.

## Lệch capability đã ghi rõ

- Dashboard chưa có route thật ở cả ba shell và Danh bạ chưa có
  route cookie-session: placeholder "Sắp có" theo chốt 6, ráp route
  thật ở slice backend sau, không đổi khung menu.
- App chỉ có một theme sáng; tương phản nhãn "Sắp có" đạt ≥4.5:1 ở
  theme này và không dùng opacity, theme tối sau này chỉ đổi cặp
  token. Chưa kiểm chứng được theme tối vì chưa tồn tại.
- Đệm cuối outlet áp ở khung (vùng cuộn của từng màn kết thúc trên
  menu) thay vì cuộn xuyên dưới menu; riêng timeline chat dùng
  đúng công thức đệm + scroll-padding của mục 0.
