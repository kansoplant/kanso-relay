# Settings — Agent và mã cards

Owner mock 2026-12-26 (mobile screenshot): compact header,
short description, one card per agent with icon actions.

- Header: title left, primary "+ Cấp mã" right on one row;
  short description under it ("Quản lý danh sách agent A2A.
  Chạm biểu tượng chi tiết để xem và quản lý mã truy cập.").
  A code is always issued for one agent, so "+ Cấp mã" opens
  an agent picker (already-loaded agents only) and then that
  agent's token detail, where "Cấp mã mới" issues it with the
  existing step-up and one-time plaintext display. "Tạo agent"
  stays as the secondary outline action beside the search box;
  creating an agent is not hidden behind the issue-code button.
- Card (every width, replacing the desktop table): avatar,
  shared `AgentNameTitle` at table size — name with a pill
  status badge beside it (Hoạt động / Tạm ngưng, via
  `nameSuffix`), subline led by the job title, then
  `@handle · số mã` meta, wrapping to at most two lines at
  every width (`sublineTwoLines`) so a long role is never
  truncated away; with no title the meta alone fills the
  subline. Two square icon buttons — pause/play
  (tạm ngưng / kích hoạt lại, with the existing suspend
  confirm) and ⓘ chi tiết. Icon buttons keep full aria-labels
  and hover titles; the card itself also opens the detail.
- Số mã is real, not simulated: the Settings agent DTO carries
  `activeTokenCount` (codes not revoked and not expired,
  either scope), counted server-side in one grouped query for
  the page — never one token request per agent. An active
  agent reads "N mã hiệu lực", a suspended one "N mã tạm khóa"
  (the codes exist but cannot authenticate until reactivation),
  and zero reads "Chưa có mã".
- Unchanged: loaded-list search, pagination ("Tải thêm
  agent"), create dialog, suspend confirm, token detail modal
  (issue/rotate/revoke, admin-scope rotate still forbidden),
  Owner-only enforcement.
