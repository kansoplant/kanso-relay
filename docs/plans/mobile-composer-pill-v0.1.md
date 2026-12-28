# Kế hoạch composer mobile dạng pill nổi tách khỏi menu bottom

Trạng thái: Codex đã duyệt kế hoạch (PR #108, head `ba3fbba2`, sau ba
điểm P2 ở vòng review 1: boolean view-state từ hook/helper, xác định
đúng số dòng hiển thị, giữ focus/bàn phím sau khi gửi kèm browser
test); Owner anh Trần chốt phạm vi 28/12/2026 và giao đội triển khai.
Tài liệu này đi kèm PR triển khai; merge và deploy trial vẫn là hai
phê duyệt riêng của Owner. Base: `main` `3bc2f33e` (PR #107 đã merge
và deploy trial: composer không còn bị menu bottom che).

## Nguồn yêu cầu và hình mẫu

Owner anh Trần gửi hai ảnh chụp giao diện Muse trên điện thoại (28/12/2026)
và chốt hướng nhìn:

- Ô gõ chữ là một pill riêng, **tách biệt với menu bottom, không nằm chung
  một nền**; cả ô gõ chữ và menu bottom đều là pill nổi trên khung chat,
  tin nhắn cuộn phía sau.
- **Các nút nằm trong ô gõ chữ**: nút cộng ở đầu ô, nút gửi ở cuối ô.
- **Nút gửi chỉ hiển thị khi đã gõ chữ** (ảnh 1: ô trống chỉ có nút cộng,
  chữ mờ "Nhắn tin" và biểu tượng mic; ảnh 2: gõ "Gõ chữ", bàn phím mở,
  nút gửi hình tròn mũi tên lên xuất hiện trong ô, menu bottom bị bàn phím
  che).
- Ô text **tràn nhiều dòng** được: pill cao dần theo nội dung thay vì một
  dòng cố định.

Hình mẫu là tham chiếu bố cục và hành vi, không sao chép thương hiệu hay
màu của Muse: màu, font, bo góc, bóng và icon lấy từ token KANSO hiện có
(`apps/web/src/styles/tokens.css`, một họ Inter tự host). Biểu tượng mic
trong ảnh mẫu **không** đưa vào: Relay chưa có nhập giọng nói, không đặt
nút chết hay nút giả (quy tắc hiện hành của dự án).

## Hiện trạng đã đọc trong code (main `3bc2f33e`)

- `apps/web/src/components/shared/message-composer.tsx` (201/250 dòng
  ES-21): composer là một `footer` nằm trong luồng bố cục, có viền trên
  (`border-t`) và nền đặc `bg-[var(--bg-surface)]` trải hết bề ngang —
  tức ô gõ chữ đang nằm trong một thanh nền liền, khác hình mẫu. Trong
  thanh đó, nút đính kèm (kẹp giấy) và nút gửi nằm **ngoài** ô text; chỉ
  riêng `textarea` là pill `rounded-[22px]` nền `--bg-subtle`. Nút gửi
  luôn hiển thị, khi chưa gửi được thì mờ đi (`disabled:opacity-50`),
  desktop có nhãn chữ "Gửi", mobile chỉ icon máy bay giấy.
- Khoảng chừa đáy mobile hiện tại (`COMPOSER_BOTTOM_PADDING_CLASS`):
  `12px + safe-area + var(--mobile-menu-height, 64px) + 8px`, desktop từ
  `md` là `md:pb-3`. Đây là kết quả PR #106/#107 và phải giữ nguyên về
  hình học: composer nằm trọn phía trên pill menu, kể cả khung hình đầu
  (chiều cao menu đo trước paint bằng `useLayoutEffect` trong
  `useMeasuredHeightVar`) và khi menu cao hơn 64px do phóng chữ 200%.
- `MobileBottomNav`
  (`apps/web/src/components/layout/mobile-bottom-nav.tsx`): pill cố định
  `inset-x-3`, đáy `12px + safe-area`, cao tối thiểu 64px, bo 32px, nền
  `--bg-surface-translucent` (trắng 85%) + blur 16px, viền
  `--border-default`, bóng `--shadow-md`, lớp `z-[var(--z-mobile-menu)]`.
  Đây chính là ngôn ngữ thị giác "pill nổi" mà composer cần theo để hai
  pill trông cùng một hệ.
- Khung app (`app-shell-frame.tsx`): outlet chat bỏ padding đáy generic
  (`CHAT_THREAD_OUTLET_CLASS`), timeline tự co phía trên composer trong
  luồng; footer chỉ xem (Monitor/viewer) là pill nổi cố định phía trên
  menu theo cùng công thức xếp lớp, kèm padding cuối timeline theo chiều
  cao đo (`--readonly-footer-height`). Lớp: nội dung < header < footer
  chỉ xem (z-40) < menu bottom (z-50) < toast < dialog.
- Logic gửi (`use-message-composer.ts`, 168/200 dòng ES-21 cho hook;
  ES-22 hook nghĩ — component hiển thị): `canSend = !sending &&
  !uploading && (draft.trim() có chữ || có tệp đính kèm sẵn sàng)`.
  Draft, tệp đính kèm, lỗi/thử lại, trả lời một tin (reply bar) đều đã
  có và không mất khi gửi lỗi. Textarea tự cao dần tới tối đa 128px rồi
  cuộn trong ô; Enter gửi, Shift+Enter xuống dòng, IME tiếng Việt không
  gửi nhầm. Hook hiện chưa phơi boolean view-state cho việc hiện nút gửi
  mobile hay trạng thái nhiều dòng; component cũng chưa giữ focus cho
  textarea sau khi bấm gửi (nút gửi hiện luôn còn trong DOM nên chưa lộ
  lỗi mất focus khi nút biến mất).
- Visual canonical `docs/visual/screens/messenger/` trạng thái
  `approved` nhưng export gốc có trước composer (README ghi "chưa có
  composer/gửi tin thì rỗng thật, chỉ xem"), nên hình pill nổi này là bổ
  sung sau export, cần ghi vào spec khi triển khai thay vì coi export là
  chuẩn cho composer.

## Mục tiêu

Ở viewport dưới `md` (điện thoại 360–390px là khổ nghiệm thu chính),
composer Messenger là một pill nổi riêng, tách khỏi pill menu bottom,
nổi trên timeline; nút đính kèm và nút gửi nằm trong pill; nút gửi chỉ
xuất hiện khi có nội dung gửi được; pill tràn nhiều dòng mượt mà; không
trạng thái nào (rỗng, nhiều dòng, đính kèm, lỗi, trả lời, bàn phím mở,
phóng chữ 200%) bị menu che hay che mất tin cuối. Desktop từ `md` giữ
nguyên bố cục hiện tại (thanh footer, nút "Gửi" có nhãn).

## Wireframe mobile (mô tả để code, không phải ảnh mẫu)

Trạng thái rỗng, bàn phím đóng:

```text
┌─────────────────────────────────────────┐
│  (tin nhắn cuộn phía sau, mờ dần dưới   │
│   hai pill nổi)                         │
│                                         │
│  ╭───────────────────────────────────╮  │  ← pill composer nổi,
│  │  + Nhắn tới Hanah…                │  │    cách hai mép 12px,
│  ╰───────────────────────────────────╯  │    không nút gửi
│        khoảng hở 8px, thấy nền chat     │
│  ╭───────────────────────────────────╮  │  ← pill menu bottom
│  │  Dashboard  Messenger  Monitor …  │  │    (giữ nguyên hiện tại)
│  ╰───────────────────────────────────╯  │
└─────────────────────────────────────────┘
```

Trạng thái có chữ, nhiều dòng, bàn phím mở:

```text
│  ╭───────────────────────────────────╮  │  ← pill cao dần, bo góc
│  │  Dòng một của tin nhắn dài        │  │    giảm còn 24px khi
│  │  dòng hai tràn xuống              │  │    nhiều dòng; text hết
│  │  +                          ( ↑ ) │  │    bề ngang, nút dòng riêng
│  ╰───────────────────────────────────╯  │
│  [        bàn phím ảo           ]       │  ← menu bottom bị bàn
└─────────────────────────────────────────┘    phím che như ảnh mẫu
```

## Spec chi tiết đề xuất

### 1. Pill composer nổi, tách nền với menu

- Mobile: bỏ nền đặc và viền trên của `footer`; composer thành lớp nổi
  cố định (fixed) hai mép cách 12px như menu (`inset-x-3`), đáy theo
  đúng công thức xếp lớp hiện tại:
  `bottom: calc(12px + env(safe-area-inset-bottom) +
  var(--mobile-menu-height, 64px) + 8px)`. Khoảng hở 8px giữa hai pill
  để lộ nền/timeline phía sau — đây là điểm "tách biệt, không chung một
  nền" trong yêu cầu. Lớp z bằng footer chỉ xem hiện tại (dưới menu
  bottom), không đổi thứ tự lớp đã chốt.
- Bề mặt pill theo token của menu bottom để cùng một hệ: nền
  `--bg-surface-translucent` + `backdrop-blur-[16px]`, viền 1px
  `--border-default`, bóng `--shadow-md`. Một dòng: bo `999px`
  (`--radius-pill`); khi nội dung từ hai dòng trở lên bo giảm còn 24px
  (`--radius-2xl`) để pill cao không bị bo quá mức ở hai đầu, chuyển bo
  góc không nhảy vị trí nút.
- Vì composer chuyển từ trong luồng sang nổi trên timeline, timeline
  phải chừa padding cuối bằng chiều cao composer đã đo cộng công thức
  xếp lớp menu, theo đúng cơ chế footer chỉ xem đang dùng
  (`useMeasuredHeightVar` công bố biến chiều cao, đo trước paint,
  `ResizeObserver` cho thay đổi sau). Biến mới đề xuất
  `--composer-height`; padding cuối timeline mobile =
  `8px + var(--composer-height) + 8px + var(--mobile-menu-height) +
  12px + safe-area`, và `scroll-padding-bottom` tương ứng để focus bàn
  phím không bị che. `COMPOSER_TIMELINE_END_PADDING_CLASS` hiện tại
  (`pb-4 md:pb-5`) chỉ còn đúng cho desktop; mobile dùng công thức đo.
  Không hard-code chiều cao composer: reply bar, chip đính kèm, thanh lỗi
  và nhiều dòng đều làm composer cao lên và timeline phải theo kịp ngay
  khung hình đầu, không nhảy.
- Desktop từ `md`: giữ nguyên footer trong luồng, nền đặc, viền trên,
  padding `md:pb-3`, không áp dụng lớp nổi. Mọi thay đổi dưới đây ghi rõ
  "mobile" đều là dưới `md`; class desktop hiện tại là chuẩn giữ nguyên.

### 2. Nút nằm trong ô, gửi chỉ hiện khi có nội dung

- Nút đính kèm chuyển vào trong pill, ở đầu ô, icon dấu cộng trên mobile
  theo hình mẫu (desktop giữ kẹp giấy ngoài ô như hiện tại). Mục tiêu
  chạm tối thiểu 44×44px, `aria-label="Đính kèm tệp"` giữ nguyên, trạng
  thái hover/focus theo token hiện có. Hành vi chọn tệp, chip đính kèm,
  gỡ tệp không đổi.
- Nút gửi mobile: hình tròn nằm trong pill ở cuối ô, icon mũi tên lên
  theo hình mẫu, nền `--action-primary`, icon `--text-inverse`, mục
  tiêu chạm 44×44px. Desktop giữ nút "Gửi" có nhãn và icon hiện tại.
- Điều kiện hiển thị nút gửi mobile là boolean view-state
  `showMobileSendButton` do hook/helper
  tính và phơi ra (mục 6), component chỉ đọc boolean để vẽ, không tự
  `trim()` draft hay tự xét trạng thái tệp: hiện khi draft sau khi cắt
  khoảng trắng có chữ, **hoặc** có tệp đính kèm đã sẵn sàng, **hoặc**
  đang gửi.
  Lý do mở rộng hơn "có chữ" trong ảnh mẫu: gửi riêng tệp đính kèm không
  kèm chữ là khả năng thật hiện có (`canSend` trong hook), ẩn nút gửi sẽ
  làm đường gửi tệp-only không với tới được. Khi chỉ đang tải tệp lên mà
  chưa có chữ và chưa có tệp sẵn sàng: chưa hiện nút gửi, chip đính kèm
  phía trên pill đã báo trạng thái đang tải; tệp sẵn sàng thì nút gửi
  xuất hiện. Draft toàn khoảng trắng coi như rỗng, không hiện nút gửi.
- Ẩn/hiện không làm nhảy chữ: ô text co giãn theo bề ngang còn lại trong
  pill, nút gửi xuất hiện ở cuối ô; không đổi chiều cao pill một dòng,
  không đẩy dòng chữ đang gõ xuống. Chuyển động nếu có phải ngắn và tôn
  trọng `prefers-reduced-motion`; không thêm thư viện animation.
- Đang gửi: nút gửi giữ nguyên vị trí, trạng thái disabled kèm chỉ báo
  đang gửi hiện có (`role="status"` sr-only giữ nguyên); gửi xong draft
  rỗng thì nút gửi biến mất trở lại trạng thái ảnh 1. Gửi lỗi: draft và
  tệp giữ nguyên, nút gửi vẫn hiện để thử lại, thanh lỗi hiện phía trên
  pill như mục 4.
- Focus và bàn phím sau khi gửi (mobile): nếu textarea đang có focus
  ngay trước khi người dùng chạm nút gửi, focus phải ở lại textarea
  trong suốt quá trình gửi và sau khi gửi xong — nút gửi biến mất khỏi
  DOM không được làm focus rơi về `body`, bàn phím ảo không được đóng,
  composer không nhảy vị trí, con trỏ về đầu ô rỗng và người dùng gõ
  tiếp ngay không cần chạm lại vào ô. Cơ chế cụ thể (chặn blur khi chạm
  nút, hay trả focus về textarea trước khi nút bị gỡ/disabled) do đội
  code chọn, nhưng phải tính cả trường hợp nút đang focus bị disabled
  lúc đang gửi, vì một số trình duyệt tự bỏ focus của phần tử disabled.
  Gửi lỗi cũng trả/giữ focus ở textarea với draft nguyên vẹn. Ngược lại,
  không tự cướp focus khi textarea vốn không có focus trước lúc gửi
  (ví dụ bấm "Thử lại" trên thanh lỗi, mở cuộc trò chuyện, đổi thread):
  chỉ bảo toàn focus đang có, không tự mở bàn phím.
- Enter gửi / Shift+Enter xuống dòng / IME không gửi nhầm: giữ nguyên
  logic hiện tại trên mọi khổ màn hình.

### 3. Tràn nhiều dòng

- Một dòng: nút cộng, chữ sát nút cộng (không khoảng hở thừa giữa
  nút và ô text), nút gửi cùng hàng. Nhiều dòng (Owner bổ sung
  28/12/2026 theo ảnh Muse): text chiếm hết bề ngang pill ở trên,
  nút cộng và nút gửi xuống một dòng chức năng riêng phía dưới text
  (cộng trái, gửi phải), không còn nằm hai bên text. Textarea tự cao
  dần tối đa 128px rồi cuộn trong ô; pill cao theo.
- Số dòng phải là số dòng **hiển thị thật**, không suy từ draft: một
  dòng dài tự wrap xuống dòng hai mà không có ký tự xuống dòng vẫn là
  nhiều dòng; đếm ký tự `\n` hay độ dài draft đều sai. Boolean
  `isMultiline` do helper thuần quyết định từ số đo thật của textarea
  (chiều cao nội dung so với chiều cao một dòng tính từ line-height,
  padding dọc và viền ở cỡ chữ hiện tại, dung sai 1px), không hard-code
  một ngưỡng px cố định nên phóng chữ 200% vẫn đúng; component chỉ đo
  trong cùng lượt tự cao dần trước paint và truyền số đo cho helper,
  chỉ cập nhật state khi boolean đổi để tránh vòng lặp render/đo. Bo
  góc 24px và dòng nút riêng đều theo boolean này; khi đã chạm trần
  128px và cuộn trong ô thì vẫn là nhiều dòng. Việc nút gửi xuất hiện
  làm ô text hẹp lại có thể khiến chữ wrap thêm một dòng — đó là số
  dòng thật mới và pill phải theo, không giữ số dòng cũ. Khi đã ở
  dạng nhiều dòng, text rộng hết pill nên một draft biên có thể đo
  còn một dòng ở bề ngang đầy nhưng vẫn wrap ở bề ngang một dòng;
  helper giữ dạng nhiều dòng cho tới khi dòng dài nhất vừa bề ngang
  một dòng (hysteresis), tránh nhảy qua lại mỗi phím gõ.
- Chiều cao tối đa 128px giữ nguyên ở vòng này; nếu nghiệm thu trên máy
  thật thấy pill nhiều dòng che quá nhiều timeline thì đó là quyết định
  riêng của Owner, không tự nới trong vòng này.
- Placeholder giữ dạng hiện tại "Nhắn tới {tên}…" (rõ người nhận trong
  nhóm nhiều agent), không đổi thành "Nhắn tin" chung như ảnh mẫu.

### 4. Reply, đính kèm, lỗi: thẻ nổi phía trên pill

- Reply bar, danh sách chip đính kèm và thanh lỗi/thử lại hiện là các
  khối phía trên hàng nhập trong cùng `footer`. Khi composer thành lớp
  nổi, ba khối này thành thẻ nổi riêng cùng bề ngang pill, xếp chồng
  phía trên pill với khoảng hở 8px, cùng bề mặt mờ/bóng như pill (thanh
  lỗi giữ màu lỗi theo token), không dính thành một nền liền với pill.
- Chiều cao đo của composer (mục 1) gồm cả các thẻ này, nên timeline
  không bị che khi chúng xuất hiện; nút gỡ tệp, huỷ trả lời, thử lại giữ
  mục tiêu chạm 44px và nhãn truy cập hiện tại.

### 5. Bàn phím ảo

- Khi bàn phím mở, menu bottom bị bàn phím che như ảnh mẫu 2 và pill
  composer phải ngồi ngay phía trên bàn phím với khoảng hở nhỏ, không
  lơ lửng cách bàn phím một khoảng bằng chiều cao menu. Khung hiện tại
  dùng `h-dvh`; hành vi thật của trình duyệt di động với phần tử fixed
  và `dvh` phải được kiểm chứng trên thiết bị thật hoặc mô phỏng
  visual viewport trước khi chốt cơ chế. Nếu `dvh` không đủ, phương án
  dự phòng là đo phần bàn phím che qua `visualViewport` và công bố biến
  inset để công thức đáy composer trừ đi phần menu đã bị che; không thêm
  cơ chế đo bàn phím riêng nếu bố cục hiện tại đã đáp ứng trên máy thật.
- Đóng bàn phím: composer trở về đúng vị trí phía trên menu, không nhảy
  hai nấc, draft và vị trí con trỏ giữ nguyên.
- Pinch zoom cũng làm visual viewport co lại như bàn phím nhưng không
  phải bàn phím, và bàn phím vẫn có thể mở khi đang zoom nên scale
  một mình không quyết định được. Phần màn hình bàn phím che thật là
  `innerHeight - visualViewport.height * scale`: pinch zoom thuần
  cho giá trị ~0 (visual height là `innerHeight / scale`) nên inset
  đọc là 0, phóng to đọc tin không nâng pill lên giữa màn hình; khi
  bàn phím mở thật lúc đang zoom, giá trị này dương và inset bố cục
  `innerHeight - visualViewport.height - offsetTop` vẫn đưa pill
  lên ngay trên mép dưới vùng nhìn thấy.

### 6. Phạm vi và ranh giới

- Chỉ lớp trình bày web mobile của `MessageComposer` và padding cuối
  timeline liên quan. Không đổi backend, API, quyền gửi hay logic gửi
  trong hook (`use-message-composer.ts`). Theo ES-22 (hook nghĩ,
  component hiển thị), mọi boolean view-state mà component cần —
  hiện nút gửi mobile (`showMobileSendButton`), có chữ/tệp sẵn sàng,
  nhiều dòng (`isMultiline`) — do hook hoặc
  helper thuần tính và phơi ra; component không tự suy diễn từ
  `draft`/`attachments`/`sending` và không tự quyết ngưỡng nhiều dòng.
  Helper thuần phải có unit test riêng cho từng boolean (rỗng, toàn
  khoảng trắng, tệp đang tải/sẵn sàng/lỗi, đang gửi; một dòng, wrap
  không có `\n`, xuống dòng thật, chạm trần 128px). Thay đổi ở hook
  chỉ gồm phơi các boolean dẫn xuất này, không thêm logic gửi mới.
- Không đổi `MobileBottomNav`, header mobile, footer chỉ xem của
  Monitor/viewer (đã là pill nổi đúng mẫu), không thêm mic/giọng nói,
  không redesign desktop, không đụng decision cards hay các lỗi UI khác
  đã ghi nhận riêng.
- ES-21 (số dòng đếm lại trên base `3bc2f33e`): `message-composer.tsx`
  201/250 dòng, `use-message-composer.ts` 168/200 dòng,
  `conversation-workspace.tsx` ở trần 250/250 dòng. Phần class pill nổi
  phải nằm trong trần component, boolean view-state nằm trong trần hook
  hoặc tách helper thuần riêng cùng thư mục; vượt trần thì tách phần
  hiển thị nút/thẻ nổi sang file component con thay vì xin ngoại lệ.
  Không thêm logic vào `conversation-workspace.tsx`; padding timeline
  theo biến đo phải đi qua class/biến CSS đã có đường truyền, hoặc tách
  helper riêng.
- Token: chỉ dùng token hiện có; nếu cần giá trị mới (ví dụ bo 24px đã
  có `--radius-2xl`, bề mặt mờ đã có `--bg-surface-translucent`) thì
  không thêm token. Không inline màu/kích thước ngoài hệ token, trừ
  công thức xếp lớp đã chốt ở PR #107.
- Khi triển khai, cập nhật ghi chú visual Messenger
  (`docs/visual/screens/messenger/README.md` hoặc spec kèm PR) ghi rõ
  composer mobile pill nổi là bổ sung theo chốt Owner 28/12/2026, để
  export cũ không bị đọc thành chuẩn ngược lại.

## Kiểm tra mô phỏng yêu cầu trước khi bàn giao Codex

Mở rộng harness hình học trình duyệt thật đã có
(`composer-geometry.browser.test.ts`, chạy tách serialized trong CI) —
dùng Playwright/Chrome có sẵn của dự án, không xây cơ chế dò trình duyệt
mới:

- Ma trận 360/375/390px × menu 64/96px (phóng chữ 200%) × safe-area
  0/34px, khung hình đầu và sau ổn định: pill composer nằm trọn phía
  trên pill menu, khoảng hở giữa hai pill đúng 8px, hai pill không chung
  nền (composer không còn nền đặc trải hết bề ngang/viền trên), hit-test
  tại tâm nút cộng, ô text và nút gửi thuộc composer, mục tiêu chạm
  ≥44px.
- Trạng thái rỗng: không có nút gửi trong DOM hiển thị; gõ một ký tự:
  nút gửi xuất hiện trong pill, chiều cao pill một dòng không đổi; xoá
  hết chữ: nút gửi biến mất; draft toàn khoảng trắng: không nút gửi.
- Tệp đính kèm sẵn sàng không kèm chữ: nút gửi hiện; đang tải tệp chưa
  sẵn sàng và không chữ: chưa hiện nút gửi, chip báo đang tải.
- Nhiều dòng: pill cao dần tới trần 128px rồi cuộn trong ô, bo góc giảm
  còn 24px, text hết bề ngang và nút cộng/gửi ở dòng riêng dưới text
  (kiểm bằng bounding box: nút nằm dưới đáy ô text), một dòng thì
  ô text sát nút cộng; timeline tin cuối không bị pill/menu che
  (padding cuối theo chiều cao đo, kiểm bằng bounding box thật). Phải
  có ca dòng dài tự wrap không có ký tự xuống dòng vẫn chuyển sang
  nhiều dòng, ca xoá chữ trở về một dòng thì bo góc/căn nút trở lại,
  và ca phóng chữ 200% không bị ngưỡng px cố định làm sai số dòng.
- Reply bar, chip đính kèm, thanh lỗi/thử lại: thẻ nổi phía trên pill,
  khoảng hở 8px, timeline không bị che, khung hình đầu không nhảy quá
  1px sau khi đo ổn định.
- Bàn phím: mô phỏng visual viewport co lại (hoặc kiểm chứng máy thật
  ghi vào bằng chứng PR): composer ngồi trên bàn phím, menu bị che,
  đóng bàn phím trở về vị trí cũ. Browser gate có cả hai ca: pinch
  zoom thuần (kể cả zoom thật qua CDP) không được tính thành bàn
  phím, và zoom kèm bàn phím thật vẫn nâng pill lên trên bàn phím. Trạng thái "sau ổn định" trong browser gate
  phải đo lặp tới khi hình học không còn thay đổi, không đọc lại
  ngay trong cùng khung hình đầu.
- Focus sau khi gửi, kiểm trong browser test thật (không chỉ jsdom):
  focus textarea, gõ chữ, chạm nút gửi bằng pointer event thật, mock
  gửi thành công; sau khi draft rỗng và nút gửi đã rời DOM,
  `document.activeElement` vẫn là textarea (không phải `body`), con
  trỏ ở đầu ô, vị trí composer/visual viewport không nhảy, và gõ tiếp
  được ngay không cần chạm lại; phải có ca chạm gửi bằng touch thật
  (`pointerType: 'touch'`), không chỉ chuột, vì handler giữ focus rẽ
  nhánh theo loại pointer. Thêm ca gửi lỗi (focus ở textarea,
  draft nguyên vẹn), ca đang gửi với nút disabled (focus không rơi),
  ca gửi riêng tệp đính kèm và ca Enter gửi. Browser test headless
  không chứng minh được bàn phím ảo iOS/Android thật có ở lại hay
  không, nên nghiệm thu máy thật ở mục dưới vẫn phải kiểm điểm này
  bằng mắt và ghi vào bằng chứng.
- Desktop từ `md`: bố cục footer, nút "Gửi" có nhãn, padding và hành vi
  không đổi; Monitor/footer chỉ xem không đổi vị trí.
- Toàn bộ web test, lint, typecheck, ES-21 đạt; browser geometry suite
  vẫn là cổng CI riêng serialized như PR #107, không làm flaky suite
  mặc định.

## Nghiệm thu và cổng quyết định

1. Codex review kế hoạch này trước; Owner chốt phạm vi sau review.
2. Đội Hanah code theo spec, QC trên dữ liệu mô phỏng, gom một PR, bàn
   giao Codex duyệt một lần. Merge và deploy trial là hai phê duyệt
   riêng của Owner.
3. Sau deploy trial, nghiệm thu bằng mắt trên điện thoại thật ở khổ
   360–390px: hai pill tách nền nổi trên chat, nút trong ô, gửi chỉ hiện
   khi có nội dung, nhiều dòng, bàn phím mở/đóng, và gửi xong bàn phím
   vẫn mở để gõ tiếp ngay. Health ok không thay nghiệm thu giao diện.
4. Rollback: thay đổi chỉ ở lớp trình bày web; revert PR là đủ, không
   migration, không đổi dữ liệu.
