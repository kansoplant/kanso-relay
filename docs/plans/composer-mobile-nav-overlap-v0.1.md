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
nổi ngay từ khung hình vẽ đầu tiên — kể cả khi menu cao hơn 64px do phóng
chữ 200% — không bị che ở bất kỳ trạng thái nào (rỗng, nhiều dòng, có tệp đính
kèm, có lỗi gửi, đang trả lời một tin), và timeline cuộn được tới tin cuối
cùng mà không bị composer hoặc menu che. Desktop (từ `md` trở lên) giữ
nguyên bố cục hiện tại.

## Phạm vi sửa đề xuất

- Chỉ sửa lớp trình bày phía web, gồm thời điểm đo đầu tiên của
  `useMeasuredHeightVar` (đo trước paint, xem mục dưới); không đổi
  backend, API, quyền gửi tin hay hành vi gửi/đính kèm/thử lại của
  composer.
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
  che composer.
- **Chiều cao thật phải có trước khung hình vẽ đầu tiên (paint), không dựa
  vào giá trị dự phòng.** Hiện `useMeasuredHeightVar`
  (`apps/web/src/components/layout/use-measured-height-var.ts`) đo trong
  `useEffect`, tức sau paint: ở khung hình đầu biến chỉ có dự phòng 64px
  trong `tokens.css`, nên khi menu thật cao hơn 64px (phóng chữ 200%,
  nhãn xuống dòng) pill vẫn che composer trong khung hình đầu rồi composer
  mới nhảy lên khi hiệu ứng đo chạy. Dự phòng cố định không giải quyết
  được việc này: chiều cao menu khi phóng chữ không có trần cố định đáng
  tin cậy, đặt dự phòng lớn hơn 64px chỉ đổi lỗi che thành hở thừa rồi
  nhảy xuống ở cỡ chữ thường. Vì vậy phạm vi sửa gồm đổi lần đo đầu tiên
  của `useMeasuredHeightVar` sang đo đồng bộ trước paint — `useLayoutEffect`
  (ứng dụng web là SPA phía client, không SSR; nếu cần giữ an toàn cho môi
  trường không có DOM thì bọc điều kiện rõ ràng, không quay lại `useEffect`
  cho lần đo đầu) — để `--mobile-menu-height` mang chiều cao thật ngay từ
  khung hình đầu tiên người dùng nhìn thấy. `ResizeObserver` giữ nguyên cho
  các thay đổi chiều cao sau đó (đổi cỡ chữ, xoay màn hình, nhãn xuống
  dòng). Hành vi hiện có phải giữ: chiều cao 0 (desktop `display:none`,
  jsdom) không ghi biến, gỡ biến inline khi unmount. Hook này dùng chung
  cho footer chỉ xem (`--readonly-footer-height`) nên footer cũng được đo
  trước paint; kiểm tra hồi quy footer bên dưới phải chứng minh không đổi
  vị trí ngoài việc hết nhảy ở khung hình đầu.
- Giá trị dự phòng 64px trong `tokens.css` và dự phòng tường minh
  `var(--mobile-menu-height, 64px)` trong công thức composer chỉ còn vai
  trò lưới an toàn cho trạng thái chưa chạy JavaScript hoặc chưa đo được
  (chiều cao 0), không phải cơ chế chống che ở khung hình đầu và không
  được viện dẫn để chấp nhận một khung hình bị che khi menu cao hơn 64px.
  Nếu chiều cao tối thiểu của pill thay đổi, dự phòng trong `tokens.css`,
  dự phòng tường minh trong công thức và test khung hình đầu phải đổi
  cùng nhau.
- Bàn phím ảo: khi ô nhập được focus và bàn phím mở, composer phải vẫn nhìn
  thấy và bấm được; kiểm tra với `h-dvh` hiện tại trên trình duyệt di động
  thật hoặc mô phỏng viewport có bàn phím, không thêm cơ chế đo bàn phím
  riêng nếu bố cục hiện tại đã đáp ứng.
- ES-21/ES-22: `message-composer.tsx` hiện 179 dòng, còn dưới trần 250;
  thay đổi chỉ ở class padding, hằng số đi kèm và thời điểm đo trong
  `use-measured-height-var.ts` (hook, trần 200 dòng), không dồn thêm logic vào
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

1. Một owner chốt công thức padding đáy, vị trí hằng số dùng chung và hợp
   đồng đo-trước-paint của `useMeasuredHeightVar` trước, đối chiếu với
   công thức footer chỉ xem và outlet hiện có.
2. Sau khi công thức chốt, sửa composer, sửa thời điểm đo trong hook và
   viết test mô phỏng làm song song ở file riêng; không ai sửa đồng thời
   cùng một file bố cục.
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
- Khung hình đầu tiên với menu cao hơn 64px (ca bắt buộc): mô phỏng menu
  cao hơn 64px (ví dụ 96px và một ca phóng chữ 200% thật) ở 360/375/390px
  và khẳng định cả ba điểm: (1) `--mobile-menu-height` đã mang chiều cao
  thật ngay sau lần render đầu, trước paint — test đơn vị cho
  `useMeasuredHeightVar` phải chứng minh lần đo đầu chạy ở pha layout
  (đồng bộ trước paint), không phải `useEffect` sau paint, ví dụ bằng cách
  kiểm tra biến đã được ghi ngay khi render kết thúc mà chưa flush hiệu ứng
  thường; (2) hình học ở khung hình vẽ đầu tiên (chụp/đo tại
  `requestAnimationFrame` đầu tiên sau khi mount, bằng tọa độ hộp bao)
  composer nằm trọn phía trên pill điều hướng, không bị che dù menu cao
  hơn dự phòng 64px; (3) vị trí composer ở khung hình đầu và sau khi
  `ResizeObserver` ổn định không lệch quá 1px — không nhảy vị trí rõ rệt.
  Ca cỡ chữ thường (menu đúng 64px) cũng phải đạt cả ba điểm. Không chấp
  nhận test chỉ kiểm tra class chứa tên biến hay chỉ đo sau khi hiệu ứng
  đã chạy, vì cả hai đều bỏ sót đúng khung hình bị che mà ca này nhắm tới.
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
  nổi phía trên menu như footer chỉ xem, và việc đổi lần đo đầu tiên của
  `useMeasuredHeightVar` sang trước paint (`useLayoutEffect`) thay cho dự
  phòng cố định để menu cao hơn 64px không che composer ở khung hình đầu.
- Merge/deploy bản thử cần Owner duyệt riêng sau khi Codex review đạt và
  Hanah QC mô phỏng xong; nghiệm thu cuối bằng mắt trên thiết bị thật của
  Owner.
