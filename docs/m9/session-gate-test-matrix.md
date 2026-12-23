# Session gate (ADR-0028) — ma trận kiểm thử đối chiếu plan v0.2 §7

| # | Tiêu chí chấp nhận | Kiểm chứng | Nơi kiểm |
|---|---|---|---|
| 1 | Chat mở bền sau một lần nhập mã, qua mốc 5 phút không hỏi lại | API: gate `ok` sau +6 phút; đọc Settings/allowlist mở qua 5 phút | `identity.integration.spec.ts`, `settings-agents.integration.spec.ts`, `settings-security.integration.spec.ts` |
| 2 | Google Owner/Admin chưa nhập Relay TOTP trong phiên bị chặn (không dựa `totpVerified`) | Assurance gắn phiên; phiên mới không assurance bị `step_up_required` | `session-gate.spec.ts`, `identity-wrappers.spec.ts` |
| 3 | Participant/Monitor không bị ép TOTP; đã bật + xác thực thì khóa như đặc quyền | Gate A không chặn vai thường; soft lock chỉ phiên lockable | `session-gate.spec.ts`, `session-gate.integration.spec.ts` |
| 4 | 59 phút còn mở, 60 phút khóa mềm; poll nền không dời mốc; heartbeat hoạt động thật dời mốc | Đồng hồ giả: 59/60 phút, heartbeat, poll không tính | `session-gate.spec.ts`, `session-gate.integration.spec.ts`, `use-session-activity` test |
| 5 | Khi khóa: API không trả nội dung, lỗi `session_locked_inactivity`; UI che + hộp mã tại chỗ giữ ngữ cảnh, Escape không tắt, focus vào ô mã | Integration chặn nội dung; overlay `aria-modal`, inert/aria-hidden ở workspace | `session-gate.integration.spec.ts`, `session-gate.test.tsx` |
| 6 | Xem Nhật ký là sensitive: hỏi mã tại chỗ, hủy không xem, sai mã giữ ngữ cảnh | Raw audit 403 không dòng nào; xác nhận rồi xem được; replay bị chặn | `settings-security.integration.spec.ts`, coordinator test |
| 7 | Gate B một lần, gắn action + payload, ≤2 phút: đổi payload/action/vai/org/phiên, hết hạn, replay đều fail | Unit guard/service + integration invite/token/audit/revoke-others | `session-gate.spec.ts`, `identity-invites.integration.spec.ts`, `settings-agents.integration.spec.ts`, `identity-sessions.integration.spec.ts` |
| 8 | Thu hồi phiên/thiết bị, revoke-others, đổi vai/mật khẩu/TOTP làm mất assurance ngay | Xóa gate state theo phiên/người; phiên hiện tại giữ assurance sau revoke-others (vừa chứng minh mã) | `identity-sessions.integration.spec.ts`, `identity-wrappers.spec.ts`, `settings-profile.integration.spec.ts` |
| 9 | Dual credential vẫn bị từ chối; CSRF cho heartbeat/mutation cookie | Guard/middleware hiện có + heartbeat qua cùng lớp CSRF | `human-session.spec.ts`, integration identity |
| 10 | Endpoint matrix đủ mọi route, route mới chưa phân loại fail-closed | Quét controller đối chiếu matrix + decorator action | `endpoint-matrix.spec.ts` (119 route) |
| 11 | Audit metadata-only: assurance, khóa/mở, xác nhận, thu hồi; không mã/digest/token/nội dung | Assert audit rows không chứa secret | `session-gate.integration.spec.ts`, `settings-profile.integration.spec.ts` |
| 12 | Nhập mã sai nhiều lần khóa tạm; heartbeat giới hạn tốc độ | 10 sai/10 phút khóa nhập mã; heartbeat 30/phút/phiên | `session-gate.spec.ts` |
| 13 | UI desktop/mobile: dialog tại chỗ giữ form, overlay khóa, heartbeat throttle | Vitest + Testing Library | `session-gate.test.tsx`, `human.test.tsx`, `AuditPage.test.tsx` |

Chưa kiểm chứng tự động trong đợt này: trình duyệt thật trên bản
trial (desktop + mobile viewport, đa tab thật) — cần kiểm sau khi
Owner duyệt merge/deploy; hành vi đa tab dựa trên poll routing
30 giây + focus/visibility refresh và trạng thái khóa phía máy chủ.
