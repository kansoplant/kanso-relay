# Deploy trial một lệnh (M8.6 PR1)

> **Trạng thái:** công cụ deploy cho stack **trial** trên máy Windows của
> Owner. Không phải production; production vẫn cần phê duyệt riêng.
> Mỗi lần deploy vẫn cần **Owner duyệt SHA cụ thể** — CLI chỉ từ chối
> deploy bất cứ thứ gì khác SHA đã duyệt, nó không tự cấp quyền deploy.

## 1. Vì sao có lệnh này

Deploy trial trước đây là chuỗi lệnh Compose thủ công; đã có lần dừng
giữa chừng vì đi sai đường Docker Desktop/WSL integration. Lệnh này
đóng gói đúng đường đã chứng minh — **Windows Docker Compose CLI** —
kèm hàng rào an toàn, để không phụ thuộc trí nhớ của agent. Chạy từ
PowerShell tại thư mục gốc repo, Docker Desktop đang chạy; **không**
cần WSL integration.

## 2. Lệnh

Kiểm tra khô (chỉ đọc, không thay đổi gì):

```powershell
node scripts/deploy-trial.mjs --dry-run --sha <sha-40-ky-tu>
```

Deploy thật (SHA phải là commit Owner đã duyệt, checkout sạch đúng SHA đó):

```powershell
node scripts/deploy-trial.mjs --sha <sha-40-ky-tu-owner-da-duyet>
# Chỉ khi Owner duyệt cả các migration đang chờ:
node scripts/deploy-trial.mjs --sha <sha-40-ky-tu-owner-da-duyet> --allow-migrations
```

Hoặc qua pnpm: `pnpm deploy:trial -- --sha <sha-40-ky-tu>`.

## 3. CLI làm gì, theo thứ tự

1. **Khóa chạy** (`~/.kanso-relay/trial-deploy/.deploy.lock`): hai deploy
   không chạy chồng nhau; khóa của tiến trình đã chết được dọn.
2. **Preflight:** có `.env.trial` + `docker-compose.trial.yml` ở thư
   mục gốc; HEAD khớp `--sha`; cây làm việc sạch; Compose CLI khả
   dụng; file Compose hợp lệ (`config --quiet` — không in cấu hình đã
   nội suy secret); service đúng `postgres/api/web`, volume và network
   `kanso-relay-trial-net` đúng của trial, chỉ `web` mở cổng
   `127.0.0.1:<WEB_HOST_PORT>:80` (`api`/`postgres` không mở cổng
   host), sai là dừng. `--sha` phải là SHA đầy đủ 40 ký tự.
   Kiểm tra cổng/cô lập có **hai lớp, đều fail-closed**: (1) parse tĩnh
   theo allowlist chặt — đúng một khóa `ports:` trong toàn file (của
   `web`, đúng một mapping loopback), từ chối anchor/merge key,
   `extends`/`include`, cú pháp flow/long, khóa lạ/trùng, thụt lề lạ,
   `network_mode`/`privileged`/`expose`/`external`, bind mount, mạng
   hay volume lạ; (2) mô hình canonical Compose tự render
   (`config --no-interpolate --format json`) được parse trong bộ nhớ
   và kiểm tra lại cổng/mạng/volume — bản render thô **không** in ra
   hay ghi log (có thể chứa giá trị `env_file`), lỗi render cũng không
   kèm nội dung output. `WEB_HOST_PORT` trùng/hỏng/ngoài 1024–65535
   trong `.env.trial` bị từ chối thay vì đoán.
3. **Khởi động postgres trial** nếu chưa chạy (chỉ project
   `kanso-relay-trial`), chờ sẵn sàng. `api`/`web` vẫn phục vụ trong
   lúc này.
4. **Sao lưu trước:** `pg_dump -Fc` của `kanso_relay_trial` vào
   `~/.kanso-relay/trial-deploy/<thoi-diem>-<sha7>.dump` (ngoài repo, thừa hưởng ACL thư mục người dùng trên Windows; đổi bằng `KANSO_RELAY_BACKUP_DIR`, đường dẫn trong repo bị từ chối), kiểm tra không rỗng
   và ghi SHA-256. Sao lưu rỗng/lỗi thì dừng trước mọi thay đổi.
5. **Cổng migration (mặc định dừng):** so migration trong checkout
   với bảng `migrations` của DB trial. Còn migration chờ mà không có
   `--allow-migrations` thì dừng — chưa build, chưa restart, bản sao
   lưu được giữ. DB có migration không có trong checkout (DB đi trước
   SHA đã duyệt) thì luôn dừng, không hạ cấp. Khi được phép, migration
   chạy qua entrypoint của container `api` như trước nay.
6. **Build + restart** chỉ `api` và `web`; `postgres` giữ nguyên.
7. **Health check:** chờ `GET http://127.0.0.1:<WEB_HOST_PORT>/health`
   trả `status: ok` (tối đa 120 giây).
8. **Nhật ký deploy:** một dòng JSON mỗi lần chạy vào
   `~/.kanso-relay/trial-deploy/deploy-log.jsonl` — SHA đã duyệt, HEAD, image
   ID của từng service, đường dẫn + hash bản sao lưu, migration chờ,
   kết quả health. Không chứa secret hay nội dung tin.

## 4. Hàng rào an toàn

- Mọi lệnh Docker đều ghim `--context default` (daemon local) +
  `-p kanso-relay-trial --env-file .env.trial
  -f docker-compose.trial.yml`; biến điều hướng `DOCKER_*`/`COMPOSE_*`/
  `GIT_*` và `WEB_HOST_PORT` của shell bị loại khỏi môi trường tiến
  trình con (không phân biệt hoa/thường, như Windows) để không đổi
  daemon/stack/cổng đã kiểm tra. CLI từ chối lệnh Docker không ghim
  đúng như vậy, và cấm tuyệt đối `down`, `prune`, `volume rm`, `-v`.
  **3 container PostgreSQL của Finance không bao giờ bị CLI chạm tới**
  vì chúng thuộc project khác và CLI không có lệnh toàn cục nào.
- Không đọc/in secret: giá trị duy nhất đọc từ `.env.trial` là
  `WEB_HOST_PORT` (không phải secret).
- **Không tự quay lui DB.** Health fail thì CLI báo rõ và dừng: kiểm
  tra log (`docker compose -p kanso-relay-trial logs api web`), ưu
  tiên sửa tiến (forward-fix) hoặc deploy lại SHA trước đã được duyệt.
  Khôi phục từ bản `pg_dump` chỉ làm thủ công, có Owner duyệt, theo
  `docs/recovery/backup-restore.md` — nhất là khi migration đã ghi dữ
  liệu mới, hạ migration có thể mất dữ liệu.
- `--dry-run` không lấy khóa, không khởi động/build/restart gì; nó báo
  môi trường, service đang chạy và migration đang chờ (nếu postgres
  đang chạy).

## 5. Khi CLI dừng

| Thông báo | Nghĩa | Việc làm |
|---|---|---|
| `does not match approved --sha` | Checkout không phải SHA đã duyệt | Checkout đúng SHA Owner duyệt, chạy lại |
| `working tree is dirty` | Có sửa chưa commit | Dọn sạch checkout; không deploy bản sửa tay |
| `another deploy is running` | Đang có deploy khác | Chờ xong; đừng xóa khóa của tiến trình còn sống |
| `migration gate: N pending` | Có migration chưa áp | Xin Owner duyệt migration, rồi `--allow-migrations` |
| `refusing to downgrade` | DB đi trước checkout | Deploy SHA mới hơn đã được duyệt |
| `health check ... did not pass` | Bản mới không khỏe | Xem log, forward-fix hoặc deploy lại SHA trước; không tự restore DB |
| `unexpected compose services/volumes` | File Compose không phải stack trial | Dừng, kiểm tra checkout — có thể đang ở nhầm repo/nhánh |
| `exactly one ports:` / `canonical compose config …` | Mapping cổng hoặc cấu hình cô lập không đúng allowlist trial | Dừng, kiểm tra diff Compose — CLI không đoán cú pháp lạ |
| `duplicate/malformed WEB_HOST_PORT` | `.env.trial` có cổng trùng hoặc hỏng | Sửa `.env.trial` còn đúng một `WEB_HOST_PORT` hợp lệ |
