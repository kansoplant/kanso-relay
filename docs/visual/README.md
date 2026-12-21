# Visual — canonical design source

Thư mục này là **nguồn chuẩn (canonical source)** cho thiết kế giao diện
KANSO Relay: wireframe, ảnh màn hình và bản export từ công cụ thiết kế
(ví dụ Google Stitch) được lưu tại đây để mọi đội — đội code của Hanah,
Codex review, agent mới onboard — cùng đọc một bản, không truyền tay qua
chat hay thư mục tạm.

Quyết định lập thư mục: Owner anh Trần, 2026-12-21. Thiết kế tối ưu giao
diện gửi cho Hanah trước; đội Hanah code theo bản đã chốt tại đây, Codex
review độc lập sau.

## Cấu trúc

Mỗi màn hình một thư mục con trong `screens/`, đặt tên kebab-case theo
chức năng, ví dụ `screens/monitor-conversation/`,
`screens/login/`, `screens/settings-members/`:

```text
docs/visual/
  README.md            <- quy ước này
  _template/README.md  <- mẫu ghi chú cho một màn hình, copy khi thêm màn mới
  screens/
    <ten-man-hinh>/
      README.md        <- ghi chú chốt của màn hình (theo _template)
      *.png / *.jpg    <- ảnh màn hình (desktop + mobile nếu có)
      export/          <- export gốc từ công cụ thiết kế (html/css/assets)
```

## Quy ước

1. **Một màn hình, một thư mục.** Ảnh, export gốc và ghi chú của cùng một
   màn hình nằm chung một chỗ; không rải file theo loại.
2. **Export gốc giữ nguyên.** Thư mục `export/` chứa nguyên bản html/css
   xuất từ công cụ thiết kế (Stitch hoặc tương đương), không sửa tay.
   Đây là tư liệu tham khảo để đối chiếu khoảng cách/màu/kích thước,
   không phải code sản phẩm và không được import vào `apps/web`.
3. **Phân biệt tham khảo và đã chốt.** Mỗi `screens/<man>/README.md` ghi
   rõ trạng thái:
   - `reference` — bản tham khảo, chưa chốt, đội code không làm theo.
   - `approved` — Owner đã chốt; ghi ngày chốt và phạm vi áp dụng.
     Chỉ bản `approved` mới là căn cứ code và nghiệm thu giao diện.
   - `superseded` — đã bị bản mới thay thế; ghi link bản thay thế,
     giữ lại làm lịch sử, không xoá.
4. **Ghi chú chốt đi kèm ảnh.** Ảnh/export không tự nói lên quyết định.
   README của màn hình phải ghi: mục đích màn hình, phần nào lấy theo
   thiết kế, phần nào giữ theo chuẩn hiện tại (tokens/shared components
   trong `docs/design/`), logic khác nhau giữa các bề mặt dùng chung
   component (Messages/Monitor, human/viewer), trạng thái
   loading/empty/error/no-permission, và điểm chưa chốt.
5. **Tokens vẫn là chuẩn.** Màu, typography, spacing, radius, shadow,
   icon lấy từ `docs/design/global-tokens.css` và shared components.
   Thiết kế export có giá trị lệch tokens thì ghi rõ trong ghi chú chốt
   là đổi tokens hay chỉnh thiết kế theo tokens — không tự ý inline
   giá trị mới vào code.
6. **Không secret, không dữ liệu thật.** Không đưa token, mật khẩu,
   cookie, email/tên khách hàng thật hay nội dung hội thoại thật vào
   thư mục này. Ảnh chụp dùng dữ liệu mô phỏng và ghi rõ là mô phỏng.
7. **Lịch sử qua git.** Mỗi lần chốt lại một màn hình, cập nhật README
   của màn đó trong cùng PR với ảnh/export mới; không ghi đè im lặng.
   Bản cũ chuyển trạng thái `superseded` thay vì xoá.

## Quan hệ với docs/design/

- `docs/design/` — chuẩn thiết kế hiện hành: tokens, wireframe/spec M8,
  UI-CHOT. Vẫn là căn cứ khi chưa có bản `approved` mới trong
  `docs/visual/`.
- `docs/visual/` — nơi tiếp nhận thiết kế/wireframe mới theo từng màn
  hình. Khi một màn hình được chốt `approved` tại đây và làm thay đổi
  chuẩn chung, cập nhật ngược `docs/design/` trong cùng PR hoặc PR
  kế tiếp để hai nơi không lệch nhau.
