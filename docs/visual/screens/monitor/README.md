# monitor

Trạng thái: `approved` (Owner anh Trần duyệt desktop + mobile và chốt bắt đầu triển khai 2026-12-22; Codex APPROVE kế hoạch remediation v0.2 với cổng V0).

Tách `desktop/` và `mobile/` riêng để sau cài dạng app PWA (PWA ngoài phạm vi vòng này). Export gốc giữ nguyên trong `export/`, dữ liệu mô phỏng.

Monitor desktop + mobile, chỉ đọc. URL canonical `/monitor[/<threadId>]`. Tab Thông tin/File/Hoạt động dùng chung Messenger/Monitor. Tab File chỉ icon theo loại, phạm vi tối đa 50 tin đã tải. Mobile slideOver phải. Lệch mẫu do capability: menu mobile theo capability (không tab Dashboard/Danh bạ trống khi chưa có capability thật; chuông/bánh răng header khi có), hiện diện/chưa đọc/preview ẩn khi thiếu nguồn uỷ quyền. Contract V0: `../../monitor-messenger-v0-contracts.md`.
