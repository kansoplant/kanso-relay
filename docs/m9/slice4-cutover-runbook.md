# KANSO Relay M9 Slice 4 — Runbook kích hoạt + cắt chuyển + cổng bằng chứng

> Chuẩn quyết định: `slice4-activation-spec.md` (Owner chốt
> 2026-12-20: Resend free + subdomain gửi riêng, SMTP thay thế được
> bằng cấu hình; `kv_` 7 ngày tắt-nhưng-khôi-phục-được). Runbook
> này là trình tự thực thi + bằng chứng. **Gộp PR ≠ triển khai
> trial**; tạo tài khoản Resend, thêm DNS, phát sinh chi phí đều
> cần Owner duyệt riêng tại thời điểm làm. Không secret nào vào
> repo/log/chat/dòng lệnh.

Người thực thi: Hanah điều phối; Codex hỗ trợ deploy/local trên
máy trial Windows; Owner tự nhập mật khẩu, quét TOTP, giữ mã dự
phòng offline — không ai nhập thay, không gửi qua chat/Relay.

## 1. Tiền điều kiện (chặn cứng)

- [ ] Slice 4 qua CI + Codex review; Owner duyệt gộp **và** duyệt
  deploy trial (hai quyết định riêng).
- [ ] Backup DB trial mới + restore drill vào DB scratch thành
  công (windows-trial §12), ghi số row đối chiếu. `kv_` còn nguyên.
- [ ] Env trial đủ: `IDENTITY_ENABLED`, `IDENTITY_SECRET`,
  `IDENTITY_OUTBOX_KEY` (+ keyring khi xoay, operations §13),
  `IDENTITY_BASE_URL=https://relay.cucmamxoi.com`,
  `IDENTITY_TRUSTED_ORIGINS`, Google client id/secret,
  `VIEWER_FALLBACK_ENABLED=true` (chưa tắt ở bước này).
- [ ] Mail: chỉ bật `IDENTITY_MAIL_ENABLED=true` +
  `IDENTITY_MAIL_TRANSPORT=smtp` khi Resend + SPF/DKIM/DMARC trên
  subdomain gửi (vd `mail.cucmamxoi.com`, from
  `no-reply@mail.cucmamxoi.com`) đã được Owner duyệt và kiểm chứng
  (cổng G2). Chưa xong thì giữ `sink` + mail tắt: UI tự ẩn
  "Quên mật khẩu?" theo `GET /identity/sign-in-capabilities`.
- [ ] nginx trial có proxy `/identity`, `/api`, `/human`
  (`apps/web/nginx.trial.conf`); `/health` ok; probe agent
  gửi/nhận/ACK không ảnh hưởng.

## 2. Bật identity, chưa mời người thật

1. Deploy Slice 4 với identity bật, chưa tạo Owner/mời ai;
   `kv_`/`kr_` chạy như cũ.
2. Kiểm chứng: chưa login `GET /identity/routing` = 401;
   `GET /identity/sign-in-capabilities` chỉ trả boolean;
   route thư viện ngoài allowlist = 404; đăng ký tự do bị chặn;
   Google lạ không tạo tài khoản; log không chứa token/secret.
3. Dừng nếu agent probe lỗi, health không ok, hoặc route identity
   lộ ngoài allowlist → rollback §5.

## 3. Bootstrap Owner một lần + kiểm chứng

Lệnh phía máy chủ (không endpoint HTTP, không nhận vai từ
client, tự vô hiệu khi đã có Owner, audit
`identity.owner_bootstrap`, user+membership+audit một transaction;
mật khẩu nhập ẩn tại terminal, không argv/env/log):

```bash
# Trên máy trial, sau migration, env DB/identity đã nạp:
BOOTSTRAP_OWNER_EMAIL=<email Owner> BOOTSTRAP_OWNER_NAME="<tên>" \
  pnpm --filter @kanso-relay/api bootstrap:owner
# Chạy lại lần hai phải bị từ chối: "an Owner already exists".
```

Owner thực hiện trên trình duyệt thật:

1. Đăng nhập email+mật khẩu → màn TOTP bắt buộc: thêm khóa vào
   app xác thực, xác nhận mã, **lưu mã dự phòng offline**, xác
   nhận đã lưu → vào Messages theo routing máy chủ.
2. Mở Monitor: thấy đúng các cuộc agent–agent (Owner mặc định),
   audit ghi mỗi lần mở nội dung; cuộc có người không lộ mặc định.
3. Đăng xuất → đăng nhập lại mật khẩu + TOTP (step-up) → ổn.
4. Đăng nhập Google **cùng email** → cùng tài khoản/vai/quyền,
   vẫn phải qua TOTP Relay; Google email khác/lạ bị từ chối,
   không tạo tài khoản.
5. Khôi phục: quên mật khẩu qua email thật → link fragment
   `/reset-password#token=…` → đặt lại → phiên cũ bị thu hồi →
   đăng nhập lại. Thử một mã dự phòng ở step-up (mã đó tiêu thụ).
6. Quyền: Settings > Members thấy mình vai Owner; cấp/thu hồi
   grant thử cho tài khoản mô phỏng; khóa/mở thử; Profile >
   Bảo mật thu hồi phiên thiết bị thứ hai.

Chưa xong bất kỳ bước nào → không sang §4, `kv_` giữ nguyên.

## 4. Ánh xạ grant viewer + cắt chuyển `kv_` 7 ngày

1. Liệt kê mọi `viewer_tokens` còn hiệu lực + grant từng cuộc
   trên trial (không tin số cũ). Owner xác minh đích danh từng
   grant: của Owner → thay bằng quyền mặc định Owner; của người
   khác → mời đúng vai + grant gán sẵn giữ hạn, hoặc chuyển
   `human_thread_grants` giữ hạn/trạng thái. Grant hết hạn/đã thu
   hồi không hồi sinh. Còn người đang hoạt động chưa ánh xạ mà
   cắt sẽ mất quyền → **chặn cắt chuyển**.
2. Mời người thật đầu tiên chỉ sau §3 xong; thư mời thật qua
   Resend; accept cả mật khẩu lẫn Google đúng email; sai email
   bị từ chối.
3. **D0** — Owner xác nhận đăng nhập + khôi phục ổn trong ngày:
   đặt `VIEWER_FALLBACK_ENABLED=false`, restart api. Server từ
   chối `kv_` ở yêu cầu kế tiếp (audit `auth.failed` /
   `viewer_fallback_disabled`), UI ẩn đường dán `kv_` theo
   capability. Token/grant **chưa thu hồi** (tắt-nhưng-khôi-phục-được).
4. **D0→D7** theo dõi hằng ngày: lỗi đăng nhập người, mail
   bounce/dead-letter (`GET /identity/mail-health` Owner/Admin
   gate-ok, hoặc SQL operations §13.3), audit bất thường, health
   + agent probe.
5. **Bật lại tạm khi sự cố** (chỉ Owner, hoặc Hanah theo ủy quyền
   Owner ghi trong sổ vận hành): giữ
   `VIEWER_FALLBACK_ENABLED=false`, đặt
   `VIEWER_FALLBACK_REENABLE_UNTIL=<ISO ≤24h tới>`, restart.
   Hết giờ switch tự đóng lại. Ghi sổ: ai bật, lúc nào, lý do,
   tín hiệu sự cố; báo Owner. **Đồng hồ 7 ngày tính lại từ lần
   tắt ổn định sau cùng.** Kill switch không hồi sinh token đã
   thu hồi riêng lẻ, không nới grant.
6. **D7** — Owner xác nhận ổn định lần cuối (không tự động theo
   lịch): thu hồi hẳn mọi viewer token + grant tạm, khóa/xóa
   danh tính `owner-monitor-viewer`, ghi audit + sổ vận hành;
   PR dọn dẹp riêng gỡ code đăng nhập `kv_` khỏi bundle/server.

Khôi phục khóa ngoài: quên mật khẩu → reset email; mất TOTP →
mã dự phòng; mất cả hai (Owner) → dừng, Owner quyết quy trình
quản trị có audit trên máy trial (xác minh trực tiếp ngoài hệ
thống, đặt lại bằng lệnh quản trị một lần, thu hồi mọi phiên).
Không mở lại `kv_` làm đường khôi phục danh tính người. Google
hỏng → mật khẩu + TOTP vẫn là đường chính thống.

## 5. Rollback

- **Trước D0:** tắt `IDENTITY_ENABLED`/quay bản deploy trước;
  `kv_` chưa đụng; dữ liệu identity giữ nguyên (migration
  expand-only, không down-migration phá dữ liệu).
- **D0→D7:** bật lại tạm theo §4.5; phiên người giữ nguyên;
  điều tra trước khi tắt lại.
- **Sau thu hồi hẳn:** không rollback `kv_`; khôi phục bằng tài
  khoản người/mời lại; sự cố hệ thống theo backup/restore hiện
  có (không restore khi api đang chạy, không `down -v`).
- Mọi rollback: `/health` ok + probe agent + ghi sổ vận hành.

## 6. Cổng bằng chứng trial G1–G11

⛔ = chặn D0/cắt chuyển nếu chưa đạt. Bằng chứng chứa dữ liệu
thật lưu ngoài repo (ảnh che email/token), ghi sổ vận hành/PR.
"Chủ bằng chứng" là người chịu trách nhiệm, không phải vai Owner.

| # | Cổng | Chủ bằng chứng | Bằng chứng yêu cầu | Điều kiện dừng |
|---|---|---|---|---|
| G1 ⛔ | Google thật qua proxy trial | Hanah + Owner | Google cùng email vào đúng tài khoản/vai; Google lạ bị từ chối không tạo tài khoản; sai email mời bị từ chối; cookie qua Cloudflare→nginx đúng HttpOnly/Secure/SameSite; redirect URI khớp origin | Tạo tài khoản lạ, sai vai, cookie thiếu Secure/HttpOnly, callback vòng lặp → giữ `kv_` |
| G2 ⛔ | Mail thật + SPF/DKIM/DMARC | Hanah + Owner (duyệt provider/DNS) | SPF/DKIM/DMARC pass trong header thư nhận ở hộp thư ngoài; mời + reset tới inbox không spam từ địa chỉ gửi chốt; bounce hiện trạng thái invite/outbox; gửi lại/thu hồi hoạt động | Spam hàng loạt, DKIM/SPF fail, reset/invite không tới → không bật mail, không bootstrap qua mail |
| G3 ⛔ | TOTP bắt buộc + step-up | Owner + frontend | Enroll lần đầu (khóa + xác nhận + mã dự phòng hiện một lần); chưa enroll không vào shell; phiên Google vẫn hỏi TOTP; step-up hết tươi 5 phút hỏi lại; mã dự phòng dùng một lần | Vào quản trị không TOTP, mã dự phòng dùng lại được, enroll kẹt → dừng kích hoạt |
| G4 ⛔ | Khôi phục tài khoản | Owner + Hanah | Quên mật khẩu → email thật → đặt lại → phiên cũ thu hồi → đăng nhập lại; link hết hạn/đã dùng bị từ chối; chỉ-Google khôi phục qua Google; mất TOTP dùng mã dự phòng | Reset không thu hồi phiên cũ, link dùng lại được, không khôi phục được Owner → không tắt `kv_` |
| G5 ⛔ | Authz/audit | Backend + Codex review | Owner Monitor mọi cuộc agent–agent + audit mỗi lần mở; Admin/Participant/Monitor chỉ cuộc grant/thành viên, thu hồi mất quyền ngay; cuộc có người không lộ qua Monitor mặc định; admin inspect metadata-only; khóa tài khoản chặn ngay; chéo tenant từ chối không lộ tồn tại; cookie+Bearer bị từ chối; route ngoài allowlist 404; vai không nhận từ client | Đọc nội dung ngoài quyền, audit thiếu, tự nâng vai được → dừng toàn bộ |
| G6 ⛔ | Quét log không rò bí mật | Backend + Hanah | Sau đủ luồng mời/reset/Google/TOTP/step-up: log api/nginx/audit không chứa URL token, mã phiên, mật khẩu, secret, mã dự phòng (link mời/reset ở fragment) | Thấy một bí mật trong log → dừng, xoay bí mật liên quan, sửa nguồn, chạy lại cổng |
| G7 ⛔ | Restart/rollback/kill switch | Codex (deploy) + Hanah | Restart api/web/postgres: health ok, phiên đúng chính sách, agent probe qua; diễn tập kill switch tắt→bật tạm (tự hết hạn)→tắt; rollback bản trước D0 trên môi trường thử; backup + restore drill đạt | Restart làm mất phiên bất thường/agent chết, kill switch không hiệu lực ở yêu cầu kế tiếp, restore fail → không D0 |
| G8 | Phiên/thiết bị | Frontend + backend | Nhớ thiết bị ~30 ngày + trần tuyệt đối; thu hồi một thiết bị không ảnh hưởng thiết bị khác/token agent; đăng xuất thu hồi phía server; reset thu hồi phiên cũ | Thu hồi không hiệu lực ngay hoặc đụng token agent → sửa trước mời người thật |
| G9 | Mời người thật đầu tiên | Owner + Hanah | Mời → thư thật → accept mật khẩu + Google đúng email đúng vai/grant, đáp đúng Messages/Monitor; hết hạn/đã dùng/đã thu hồi không dùng lại; gửi lại vô hiệu link cũ; mời Monitor bắt buộc ≥1 cuộc | Accept sai vai/grant/landing, link cũ còn dùng → dừng mời tiếp |
| G10 | UI trình duyệt thật | Frontend + Hanah QC | Desktop + điện thoại hẹp, dữ liệu thật: login 2 cách, enroll, step-up, Messages/Monitor, Members, Profile bảo mật, trạng thái trống/lỗi/không quyền; không tràn, không nút giả, token/component KANSO, mắt mật khẩu trong ô | Màn chính không dùng được trên điện thoại hoặc điều khiển chết → chưa xong Slice 4 |
| G11 | Không hồi quy agent | Hanah + Codex | Agent gửi/nhận/ACK/queue/MCP/asset như trước; dead-letter không tăng bất thường do Slice 4; health-poll ngoài máy ok | Agent gián đoạn vì identity → rollback §5 |

## 7. Bí mật (tóm tắt; chi tiết operations §13)

`IDENTITY_SECRET`, `IDENTITY_OUTBOX_KEY` (keyring xoay không kẹt
hàng chờ), `GOOGLE_CLIENT_SECRET`, `IDENTITY_SMTP_PASSWORD`:
sinh/lưu/sao lưu ngoài repo, đơn mục đích (config từ chối dùng
chung), xoay theo operations §13.1–13.2, kiểm chứng đăng nhập +
một thư mời + một reset sau restore/restart. Mã dự phòng Owner
giữ offline ngoài máy trial/repo/chat.
