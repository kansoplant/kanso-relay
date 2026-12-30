# Links filter, mobile buttons, security allowlist and Members

Owner feedback 2026-12-26: desktop File rail must show the
Liên kết filter like mobile; link URLs must be compact instead
of large full-length text; mobile buttons should feel refined
and compact like iOS apps. Same round, Settings > Bảo mật hệ
thống allowlist: the long explanation should not stand under
the title.

- File filters: five equal columns, one row, including Liên kết.
- Link row (`RailLinkRow`, same frame as `RailFileRow`): 36px
  icon box, one-line truncated host/path, trailing ↗, small
  one-line metadata `Liên kết · người gửi · dd/MM/yyyy HH:mm`
  (`formatDateTimeShort`); the whole row is one external
  link and the full URL remains the link target and title.
- Mobile shared button/filter/segmented controls: pill radius,
  subtle selected/primary shadow where applicable, press scale;
  coarse-pointer target remains at least 44px. Desktop returns
  to the existing compact radius and no press scale.
- Rail tabs/close and file rows match: pill segmented track,
  press scale with transform in the transition, focus ring;
  shadow sits on filled/outline variants only, never ghost/link.
- Security allowlist: one compact title, "Danh sách cho phép
  nhắn tin (n)" (no duplicate mobile group label), with the
  default-open explanation (first row closes the list, removing
  the last row widens it again) in the shared tooltip behind a
  circled "i" beside the title, end-aligned so the popup stays
  on screen. Actionable warnings (first-row close, duplicate
  pair) stay visible in the form/confirm dialogs. The add form
  keeps Agent gửi / Agent nhận; "Thêm vào danh sách" is
  full-width on mobile and auto-width, right-aligned at the
  desktop (`lg`) two-column form width.
- Settings > Thành viên redesigned to the Owner reference image
  (2026-12-26): compact header (title + "+ Mời" button, full
  "Mời thành viên" name kept for assistive tech, no description
  line); search row ("Tìm theo tên hoặc email...") with an
  advanced-filter icon button (sliders, 44px) opening a panel
  that holds the Vai trò / Trạng thái filters plus "Xóa bộ lọc"
  — the button shows a count badge while filters are active so a
  collapsed panel never hides a filtered list; segmented control
  "Thành viên (n) / Lời mời (n)" with real counts (radius-16
  track, selected segment on the surface with a small shadow,
  capped width on desktop); mobile member cards with avatar,
  name, pill role badge, email, status (green dot when active;
  "Bị khóa" badge replaces the role badge and the role moves
  after the email) and a ⋮ menu button opening the same member
  detail as the desktop table's "Quản lý". Invite, detail,
  search (diacritic-insensitive), role/status filtering and
  invite resend/revoke behaviour are unchanged; grant-expiry
  text from the reference has no member backend and is not
  faked.
- Thread column search (Owner 2026-12-26): the search-scope
  explanation tooltip moves inside the search field's trailing
  edge — no button left outside the field — so the field spans
  the full column width, balanced with the filter tabs below.
  The tooltip keeps its label, end-aligned popup and
  hover/focus/tap behaviour; while typing, the clear button
  appears to the tooltip's left inside the field and the
  input's right padding grows so typed text never runs under
  either button. Search scope and behaviour are unchanged.
