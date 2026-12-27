# Kế hoạch sửa composer bị thanh điều hướng nổi che ở viewport hẹp

Trạng thái: kế hoạch để Codex review trước khi code. Chưa merge, chưa deploy.

## Bối cảnh và nguyên nhân đã xác định

Ở viewport hẹp (dưới breakpoint `md`, gồm điện thoại 360–390px), thanh điều
hướng dưới dạng pill nổi (`MobileBottomNav`) được cố định (`fixed`) cách đáy
`12px + env(safe-area-inset-bottom)`, cao tối thiểu 64px và chiều cao đo thực
tế được công bố qua biến `--mobile-menu-height`. Trong khi đó composer của
Messenger (`MessageComposer`) nằm trong luồng bố cục ở đáy khung `h-dvh` và
chỉ chừa padding đáy `8px + env(safe-area-inset-bottom)`. Outlet của màn hình
chat (`CHAT_THREAD_OUTLET_CLASS`) cũng bỏ padding đáy generic dành cho menu
nổi để tránh tính hai lần. Kết quả là pill điều hướng nổi đè lên composer:
ô nhập tin, nút đính kèm và nút gửi bị che một phần hoặc toàn bộ, không bấm
được trọn vẹn.

Footer chỉ xem (`ReadOnlyChatFooter`) không gặp lỗi này vì nó đã được xếp
nổi phía trên menu theo đúng công thức
`12px + safe-area + var(--mobile-menu-height) + 8px`, kèm padding cuối
timeline tương ứng. Composer là phần tử đáy duy nhất của màn hình chat chưa
theo hợp đồng xếp lớp đó.

## Mục tiêu

Ở mọi viewport hẹp, composer hiển thị trọn vẹn phía trên thanh điều hướng
nổi, không bị che ở bất kỳ trạng thái nào (rỗng, nhiều dòng, có tệp đính
kèm, có lỗi gửi, đang trả lời một tin), và timeline cuộn được tới tin cuối
cùng mà không bị composer hoặc menu che. Desktop (từ `md` trở lên) giữ
nguyên bố cục hiện tại.

## Phạm vi sửa đề xuất

- Chỉ sửa lớp trình bày phía web; không đổi backend, API, quyền gửi tin hay
  hành vi gửi/đính kèm/thử lại của composer.
- Phương án ưu tiên: composer chừa khoảng trống phía dưới bằng đúng chiều
  cao menu đã đo, theo cùng công thức với footer chỉ xem — padding đáy trên
  mobile là
  `calc(12px + env(safe-area-inset-bottom) + var(--mobile-menu-height) + 8px)`
  thay cho `8px + safe-area` hiện tại, và trở về padding desktop hiện tại từ
  `md` trở lên. Composer vẫn nằm trong luồng bố cục nên timeline tự co lại,
  không cần đo chiều cao composer hay padding timeline theo công thức mới;
  `COMPOSER_TIMELINE_END_PADDING_CLASS` giữ nguyên.
- Không ẩn thanh điều hướng trong cuộc trò chuyện và không đổi thứ tự lớp
  (z-index) hiện có: menu vẫn là lớp điều hướng chính ở đáy, composer nằm
  phía trên nó về mặt hình học chứ không tranh lớp.
- Không dùng chiều cao menu cố định 64px trong công thức: phải dùng
  `--mobile-menu-height` đã đo để menu cao hơn khi phóng chữ 200% vẫn không
  che composer. Giá trị dự phòng trước khi đo được chốt rõ là **64px** —
  bằng chiều cao tối thiểu của pill điều hướng và bằng giá trị dự phòng
  hiện có trong `tokens.css` (`--mobile-menu-height: 64px`). Công thức
  composer phải ghi dự phòng tường minh
  `var(--mobile-menu-height, 64px)` để ngay khung hình đầu tiên, trước khi
  `useMeasuredHeightVar` kịp đo và ghi biến inline, khoảng chừa đáy đã
  bằng đúng chiều cao menu tối thiểu: composer không bị che và không nhảy
  vị trí khi giá trị đo thực tế (64px ở cỡ chữ thường) được ghi vào. Khi
  menu cao hơn 64px (phóng chữ 200%), giá trị đo ghi đè dự phòng và
  composer dịch lên theo; khoảng dịch này là chấp nhận được vì chỉ xảy ra
  một lần ngay sau khung hình đầu, nhưng kiểm tra khung hình đầu bên dưới
  phải chứng minh composer không bị che ở cả hai thời điểm. Không được
  đặt dự phòng nhỏ hơn 64px (composer bị che ở khung hình đầu) hay lớn
  hơn chiều cao tối thiểu của menu (hở thừa rồi nhảy xuống khi đo xong);
  nếu chiều cao tối thiểu của pill thay đổi, dự phòng trong `tokens.css`,
  dự phòng tường minh trong công thức và test khung hình đầu phải đổi
  cùng nhau.
- Bàn phím ảo: khi ô nhập được focus và bàn phím mở, composer phải vẫn nhìn
  thấy và bấm được; kiểm tra với `h-dvh` hiện tại trên trình duyệt di động
  thật hoặc mô phỏng viewport có bàn phím, không thêm cơ chế đo bàn phím
  riêng nếu bố cục hiện tại đã đáp ứng.
- ES-21/ES-22: `message-composer.tsx` hiện 179 dòng, còn dưới trần 250;
  thay đổi chỉ ở class padding và hằng số đi kèm, không dồn thêm logic vào
  `conversation-workspace.tsx` (đang chạm trần 250/250). Nếu cần hằng số
  dùng chung cho công thức xếp lớp, đặt cạnh hằng số outlet/menu hiện có để
  footer chỉ xem, composer và outlet không lệch công thức về sau.

## Ngoài phạm vi

- Không thiết kế lại thanh điều hướng, composer hay màn hình Messenger;
  không đổi mẫu hình ảnh đã duyệt ngoài khoảng trống đáy cần thiết.
- Không sửa các lỗi giao diện khác đã ghi nhận ở vòng kiểm tra trình duyệt
  trước (bộ lọc Monitor, trạng thái trống tab File, tìm kiếm Messenger,
  thanh điều hướng trái desktop, thẻ agent bị cắt chữ) — các lỗi đó thuộc
  lát cắt riêng.
- Không thêm typing/seen/reaction/realtime, thẻ quyết định hay kênh ngoài.

## Cách chia việc song song an toàn

1. Một owner chốt công thức padding đáy và vị trí hằng số dùng chung trước,
   đối chiếu với công thức footer chỉ xem và outlet hiện có.
2. Sau khi công thức chốt, sửa composer và viết test mô phỏng làm song song
   ở file riêng; không ai sửa đồng thời cùng một file bố cục.
3. Hanah tích hợp, QC dữ liệu mô phỏng ở viewport hẹp và desktop, chụp
   bằng chứng mô phỏng, gom một PR rồi bàn giao Codex một lần.

## Kiểm tra mô phỏng bắt buộc

- Hồi quy hình học ở 360px, 375px và 390px: composer nằm trọn phía trên
  pill điều hướng, khoảng hở giữa composer và menu đúng công thức, ô nhập,
  nút đính kèm và nút gửi đều chạm được tối thiểu 44px và không bị phần tử
  nào che (kiểm tra bằng tọa độ hộp bao, không chỉ kiểm tra class).
- Trạng thái composer cao: nhập nhiều dòng tới chiều cao tối đa, có tệp
  đính kèm, có thông báo lỗi kèm nút thử lại, có thanh trả lời — composer
  vẫn không bị menu che và timeline vẫn cuộn tới tin cuối.
- Menu cao bất thường: mô phỏng `--mobile-menu-height` lớn hơn 64px (phóng
  chữ 200%) và safe-area-inset-bottom khác 0; composer dịch lên theo đúng
  lượng tăng, không che và không hở thừa.
- Khung hình đầu tiên (chưa đo menu): mô phỏng trạng thái biến
  `--mobile-menu-height` chưa được ghi inline (chỉ còn dự phòng 64px trong
  `tokens.css` và dự phòng tường minh `var(--mobile-menu-height, 64px)`
  trong công thức) ở 360/375/390px — composer phải nằm trọn phía trên pill
  điều hướng ngay từ khung hình đầu, không chờ hiệu ứng đo; sau khi giá
  trị đo được ghi vào (64px ở cỡ chữ thường, lớn hơn khi phóng chữ 200%),
  composer không bị che và ở cỡ chữ thường không dịch chuyển so với khung
  hình đầu. Test phải khẳng định cả giá trị dự phòng 64px lẫn hình học ở
  hai thời điểm, không chỉ kiểm tra class chứa tên biến.
- Desktop từ `md` trở lên: composer, timeline và thanh bên giữ nguyên như
  trước khi sửa; không còn padding dành cho menu mobile.
- Monitor và các màn hình chỉ xem: footer chỉ xem giữ nguyên vị trí phía
  trên menu, không bị ảnh hưởng bởi thay đổi của composer.
- Gửi tin, đính kèm, thử lại sau lỗi và hủy trả lời vẫn hoạt động như cũ
  trên dữ liệu mô phỏng; không mất bản nháp khi composer đổi chiều cao.
- ES-21/ES-22: báo bằng chứng số dòng các file chạm tới, không file nào
  vượt trần.

## Cổng quyết định

- Codex review kế hoạch này trước khi code; điểm cần Codex xác nhận là
  phương án chừa khoảng trống dưới composer so với phương án xếp composer
  nổi phía trên menu như footer chỉ xem.
- Merge/deploy bản thử cần Owner duyệt riêng sau khi Codex review đạt và
  Hanah QC mô phỏng xong; nghiệm thu cuối bằng mắt trên thiết bị thật của
  Owner.
