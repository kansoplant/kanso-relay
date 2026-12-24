# Contract dùng chung toàn app — slice S0 (Settings/Profile visual)

Căn cứ: kế hoạch sửa visual Settings/Profile v0.6 (24/12/2026), sáu chốt
Owner trong kế hoạch, và code export tại
`docs/visual/screens/settings/{desktop,mobile}/export/` cùng
`docs/visual/screens/profile/{desktop,mobile}/export/`. Slice này chỉ
chuẩn hoá contract dùng chung; khung app (S1), Thành viên/Agent (S2),
Bảo mật/Nhật ký (S3) và Profile (S4) là các slice riêng sau.

## Token và thang chữ

- Một font Inter tự host toàn app (`@fontsource-variable/inter`, gồm
  subset tiếng Việt); không Google Fonts/CDN, không font riêng từng màn.
  Token `--font-mono` dùng cùng stack Inter.
- Màu nền theo export: canvas `#F7F8F7`, surface trắng, sidebar
  `#F0F3F2`, subtle `#EDF0EE`, hover `#E9EEEB`, selected `#DFEAE3`,
  primary `#285446`, border `#DDE4DF`.
- Thang chữ export: title-lg 22/28, title-md 17/22, title-sm 15/20,
  body-md 15/21, body-sm 13/18, label-md 12/16/500, label-sm 12/14/500,
  mono-sm 12/18. Tailwind `text-xs/sm/base/lg/xl` và các token
  `--text-*` trong `apps/web/src/styles/tokens.css` cùng theo thang này.
- Radius export: xs 6, sm 8, md 12, lg 16, bubble 18, pill 999.
  Spacing 4/8/12/16/20/24/32.
- Focus ring 2px màu `--border-focus` trên mọi primitive dùng chung.
- Vùng chạm: nút/input/menu tối thiểu 44px trên coarse pointer
  (`.coarse-touch-target`), kể cả khi desktop dùng mật độ 32–40px.

## Component dùng chung

- Nút: cao 36 (nhỏ 32), px16 (nhỏ px8 py4), radius 8, chữ 12/16/500
  (nhỏ 12/14), không shadow; nút phụ nền subtle, viền border-default.
  Hành động phá hủy dạng chữ dùng variant `destructive-outline` (có
  viền, màu error), không ghost text trần.
- Input/select/textarea/search: radius 8, nền subtle, chữ 13/18, px12;
  cao 44 mobile, 40 từ md, ≥44 trên coarse pointer; focus nền surface
  + ring 2px; nhãn form 12/16/500 cách ô 4px.
- Thẻ: radius 12, viền border-default, không shadow; tiêu đề thẻ
  15/20/600, mô tả 13/18.
- Badge/nhãn trạng thái: radius 6, px8 py2, chữ 12/14/500, không
  viền; badge chính dùng primary-container, không nền primary đặc.
- Menu: mục Settings cao 32 desktop (44 coarse/mobile), gap icon–chữ
  12, radius 8, chữ 12/16/500; dropdown mục chữ 13/18, radius 8;
  tab chữ 12/16/500, badge đếm radius 6.
- Bảng: header nền subtle, ô px16 py12, header 12/14, thân 13/18.

## Tương phản ≥ 4.5:1

Màu chữ trạng thái của export chưa đạt 4.5:1 trên nền badge tương ứng
(warning 2.76:1, success 4.08:1, error 3.99:1, info 3.81:1, offline
2.26:1) nên token chữ được làm đậm, giữ nguyên nền export:
success `#2E7654` (4.72:1), warning `#82642C` (4.81:1), error
`#AC4646` (4.75:1), info `#496E87` (4.63:1), offline `#646E68`
(4.61:1). Trạng thái disabled dùng nền `--state-disabled-bg` và chữ
`--text-secondary` (5.04:1), không làm mờ chữ bằng opacity. Chữ phụ
`--text-secondary` đạt 6.28:1 trên trắng và 5.47:1 trên subtle;
placeholder input dùng màu này.

## Nhãn tiếng Việt

Vai trò: Chủ sở hữu / Quản trị / Thành viên / Chỉ xem (thay Owner /
Admin / Participant / Monitor). "Đăng xuất" thay Log out, "Hồ sơ cá
nhân" thay Profile, "Tên định danh" thay Handle, "Bị khóa" thay
"Đã khoá", trạng thái bận "Đang xử lý…" thay "Working…". Messenger và
Monitor giữ nguyên vì là tên mục điều hướng trong export, không phải
nhãn vai trò.

## Bảng ẩn capability (chưa có backend thì ẩn, không nút chết/số giả)

| Hạng mục trong export | Trạng thái | Cách xử lý |
| --- | --- | --- |
| Thương hiệu (menu + màn) | Chưa có backend | Ẩn menu theo capability |
| Chuông thông báo + badge đếm | Chưa có backend thông báo | Ẩn |
| Ảnh đại diện, phòng ban | Chưa có backend | Ẩn trường/cột |
| Đăng nhập gần nhất, hoạt động gần nhất | Chưa có backend | Ẩn cột |
| Mô tả, số mã, tên mã agent | Chưa có backend | Ẩn; giữ tiền tố mã thật |
| Tên hội thoại trong lời mời | Chỉ có grantThreadIds | Hiện đếm số thật |
| Allowlist email/tên miền | Backend thật là cặp agent gửi→nhận | Giữ bản chất backend, mượn bố trí |
| Tắt/thu hồi mã dự phòng `kv_` | Backend read-only | Ẩn nút, giữ cảnh báo |
| Sửa chính sách phiên/2FA, phiên toàn tổ chức | Backend chỉ đọc | Hàng nhãn–giá trị, ẩn select |
| SSO SAML, IP allowlist, HMAC | Chưa có backend | Không đưa vào (chốt 1) |
| Cột Kết quả/nhóm Nhật ký, số hôm nay, chấm màu | Chưa có backend | Ẩn |
| Tìm mờ toàn hệ thống | Chỉ lọc dữ liệu đã tải | Ghi rõ phạm vi trên giao diện |
| Tùy chọn cá nhân (giao diện/ngôn ngữ/thông báo) | Chưa có backend | Ẩn |
| Composer gửi tin human | Chưa có backend gửi tin | Footer read-only (chốt 5, S1) |
| Dashboard/Danh bạ ở cookie-session entry | Chưa có route thật | Placeholder "Sắp có" (chốt 6, S1) |
| Badge "Dữ liệu mô phỏng", số đếm mô phỏng | Dữ liệu mẫu export | Không đưa vào thật |

## Hồi quy bắt buộc khi đổi contract

Messenger, Monitor, Dashboard, Danh bạ và dialog dùng chung phải giữ
bố cục sau khi đổi primitive/token; kiểm tra bằng test hiện có của các
màn đó cộng test contract S0. Nghiệm thu visual thật (desktop
1440/1280/1024/900, mobile 430/390/360, zoom 200%, bàn phím ảo) thuộc
slice S5 sau deploy được duyệt riêng.
