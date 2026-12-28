# messenger

Trạng thái: `approved` (Owner anh Trần duyệt desktop + mobile và chốt bắt đầu triển khai 2026-12-22; Codex APPROVE kế hoạch remediation v0.2 với cổng V0).

Tách `desktop/` và `mobile/` riêng để sau cài dạng app PWA (PWA ngoài phạm vi vòng này). Export gốc giữ nguyên trong `export/`, dữ liệu mô phỏng.

Messenger nhóm desktop + mobile danh sách/khung chat. URL canonical `/messenger[/<threadId>]`. Nút tạo nhóm/thêm thành viên chờ slice nhắn tin người–agent, không nút chết; chưa có composer/gửi tin thì rỗng thật, chỉ xem. Contract V0 (capability, trường ẩn, Activity, File 50 tin đã tải, mobile nav theo capability): `../../monitor-messenger-v0-contracts.md`.

Bổ sung 28/12/2026 (Owner chốt, kế hoạch `docs/plans/mobile-composer-pill-v0.1.md`): composer mobile là pill nổi riêng tách khỏi pill menu bottom (khoảng hở 8px, không chung nền), nút đính kèm dấu cộng và nút gửi tròn mũi tên lên nằm trong pill, nút gửi chỉ hiện khi có nội dung gửi được, một dòng chữ sát dấu cộng, nhiều dòng text hết bề ngang với nút ở dòng riêng phía dưới (bo 24px, trần textarea 128px); reply/tệp/lỗi là thẻ nổi phía trên pill. Export gốc không có composer nên không phải chuẩn cho phần này; desktop giữ footer và nút "Gửi" có nhãn như hiện tại.
