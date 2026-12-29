# Triển khai thử nghiệm KANSO Relay trên Windows (WSL2 + Docker + Cloudflare Tunnel)

> **Trạng thái:** hướng dẫn thử nghiệm cho Owner (anh Trần) tự thực hiện
> trên máy Windows của mình. **Không phải triển khai production.**
> Production vẫn theo `docs/deployment/production.md` và cần phê duyệt
> riêng (D-9) trước khi triển khai — tài liệu này không thay thế quyết
> định đó.
>
> **Ngày viết:** 2026-12-08. **Commit gốc:** `5207a61` (main);
> cập nhật theo main `03c9e25` (Worker B merge xong packaging) và kết
> quả kiểm chứng của Worker C. **Cập nhật cổng 2026-12-08**
> (branch `docs/windows-trial-ports`): web publish host
> `127.0.0.1:18700` qua biến `WEB_HOST_PORT` (mặc định 18700 —
> host `3000`/`8080` đã dành cho ứng dụng khác); `api` (`:3000`
> nội bộ) và `postgres` (`:5432` nội bộ) **không publish** cổng
> **Đơn giản hóa 2026-12-08** (branch `docs/windows-trial-simplify`,
> theo môi trường thực tế Owner xác nhận): máy đã có sẵn Git, Docker
> Engine, Docker Compose, WSL2, Cloudflared — chỉ còn cài thêm
> distro Ubuntu WSL riêng (§3.2); ổ C còn trống 223GB, đợt thử nghiệm
> cần dưới 10GB. GitHub là nguồn mã chính thức (§4, cách chính),
> bundle chỉ là bàn giao dự phòng. Owner giữ `MASTER_KEY` và Admin
> Token đầu tiên (§5.1, §7.1). 3 container PostgreSQL của hệ thống
> Finance đang chạy trên máy — TUYỆT ĐỐI KHÔNG tác động (§1.2, §3.7,
> §6.2, §12.3). **Phạm vi task:** `WINDOWS-TRIAL-2026-12-08`.
>
> **Domain thử nghiệm đã chốt 2026-12-08** (branch
> `docs/windows-trial-domain`): `relay.cucmamxoi.com` —
> `CORS_ORIGINS` và `RELAY_PUBLIC_URL` =
> `https://relay.cucmamxoi.com`, hostname Tunnel
> `relay.cucmamxoi.com`. Mọi ví dụ đã chốt trong tài liệu đã dùng
> giá trị thật này.
>
> **⚠️ CHƯA ĐƯỢC KIỂM CHỨNG — đọc trước khi làm:**
>
> 1. File packaging thử nghiệm (`docker-compose.trial.yml`,
>    `.env.trial.example`, `apps/api/Dockerfile`,
>    `apps/web/Dockerfile`, `apps/web/nginx.trial.conf`,
>    `apps/api/docker-entrypoint.sh`) **đã có trong repo** từ main
>    `03c9e25` (Worker B merge xong). Worker B đã kiểm tra
>    `docker compose config` bằng Compose v5.8.1 — nhưng đó chỉ là
>    kiểm tra YAML/interpolation, **không phải chạy stack thật**.
>    `compose up` lần đầu, build image, migration thật và mọi kiểm
>    tra qua Tunnel **chỉ làm được trên máy Windows của Owner**.
> 2. Migration trong container `api` đã chốt: entrypoint
>    `apps/api/docker-entrypoint.sh` tự chạy migration từ JS đã
>    biên dịch (`typeorm -d dist/database/data-source.js
>    migration:run` — runtime prod-only, không cần ts-node) khi
>    container khởi động, rồi mới chạy `node dist/main.js` (§6.4).
> 3. Kiểm chứng local của Worker C **đã pass** (3 test script, 44
>    assertions; probe production.md §11 bước 1–10 + 12; MCP +
>    8 trường hợp lỗi; health-poll; backup/restore + giải mã sau
>    restore) — nhưng đó là kiểm chứng trên máy local, **không suy
>    ra** được cho các bước chỉ làm được trên máy Windows của Owner:
>    dashboard trả 200 qua Tunnel (§9.4), kiểm tra qua Tunnel/TLS
>    (§9), systemd/hook thật và `compose up` lần đầu trên Windows.
>    Tài liệu ghi rõ kết quả kỳ vọng của từng bước để Owner biết
>    bước nào đạt, bước nào chưa.
>
> **Deploy các bản sau lần đầu:** dùng lệnh một chạm M8.6
> `node scripts/deploy-trial.mjs --sha <sha-40-ky-tu-owner-duyet>` theo
> `docs/deployment/deploy-trial.md` (khóa chạy, sao lưu `pg_dump`,
> cổng migration mặc định dừng, health check, nhật ký deploy) thay cho
> chuỗi lệnh Compose thủ công trong tài liệu này. Tài liệu này vẫn là
> nguồn cho lần dựng stack đầu tiên, Tunnel và kiểm chứng §9–§10.
>
> Tài liệu liên quan: `docs/deployment/production.md` (bản production —
> nguồn của các thủ tục token, backup, kiểm tra §11),
> `docs/deployment/docker.md` (Compose dev),
> `docs/deployment/operations.md` (vận hành hằng ngày),
> `docs/recovery/backup-restore.md` (nguyên tắc backup),
> `docs/api/rest.md` (§2 auth + rate limit, §5.3–§5.7 endpoint),
> `docs/api/mcp.md` (endpoint `POST /mcp`, Streamable HTTP),
> `docs/deployment/native-hook.md` §6 (fallback — chỉ để ghi chú).

Quy ước trong tài liệu này:

| Ký hiệu | Ý nghĩa |
|---|---|
| Trial subdomain | ĐÃ CHỐT 2026-12-08: `relay.cucmamxoi.com` (§15). Mọi lệnh trong tài liệu đã dùng giá trị thật; ký hiệu `<subdomain>` không còn dùng ở đâu khác trong tài liệu này |
| `<domain>` | Domain Owner đang dùng (domain của Orca — xem §15, chỉ để tránh trùng subdomain) |
| `RELAY_PUBLIC_URL` | `https://relay.cucmamxoi.com` (đã chốt 2026-12-08) |
| **PowerShell** | Lệnh chạy trong PowerShell trên Windows (quyền admin khi có ghi chú) |
| **WSL2** | Lệnh chạy trong terminal Ubuntu của WSL2 |

**Nguyên tắc dừng:** làm theo đúng thứ tự. Bước nào fail thì **dừng
ngay ở bước đó**, ghi lại thông báo lỗi đầy đủ, không bỏ qua để làm
bước sau. Bảng rollback ở §13.

---

## 1. Mục đích và phạm vi

### 1.1 Mục đích

Chạy thử KANSO Relay trên máy Windows của Owner để kiểm chứng rằng
stack Docker + Tunnel hoạt động end-to-end (API → PostgreSQL →
dashboard → Tunnel → MCP), **trước khi** quyết định có triển khai
lên Cloud Server hay không.

### 1.2 Phạm vi — stack thử nghiệm độc lập

- Stack thử nghiệm chạy **hoàn toàn độc lập**: container riêng,
  database riêng (`kanso_relay_trial`), volume riêng
  (`relay_trial_pgdata`), token riêng, dữ liệu riêng.
- **KHÔNG thay thế hệ thống giao tiếp hiện tại.** Không agent thật
  nào được nối hook vào stack thử nghiệm, trừ khi Owner quyết định
  riêng sau khi §9–§10 đạt.
- **KHÔNG ảnh hưởng Orca.** Không sửa, không xóa, không chạm vào
  tunnel, hostname hay ingress rule hiện có của Orca (§8 ghi rõ
  điều này ở từng thao tác). Tunnel của Relay là hostname **mới**,
  thêm vào bên cạnh.
- **KHÔNG phải production.** Dữ liệu thử nghiệm không tự động chuyển
  lên Cloud Server sau này (§14). Master key và token của bản thử
  nghiệm chỉ dùng cho bản thử nghiệm.
- **TUYỆT ĐỐI KHÔNG tác động 3 container PostgreSQL của hệ thống
  Finance đang chạy trên máy.** Mọi lệnh Docker/Compose trong tài
  liệu này đều chỉ rõ project trial (`kanso-relay-trial`) hoặc
  container trial; không dùng lệnh dọn dẹp toàn cục. §3.7 ghi rõ
  lệnh nào cấm và cách ghi lại 3 container trước khi làm gì; §6.2
  kiểm tra lại trước khi chạy stack, §12.3 kiểm tra lại sau khi
  dừng stack.

### 1.3 Điều kiện dừng của toàn bộ đợt thử nghiệm

Dừng và báo cho Hanah (điều phối viên) khi gặp bất kỳ điều nào sau:

- Một bước trong §3–§10 fail và không khắc phục được bằng bảng
  rollback §13.
- Phát hiện secret (master key, token, mật khẩu DB) đã lọt ra ngoài
  (dán nhầm vào chat/ticket, commit nhầm vào git).
- `/health` không trả `status: ok` sau khi đã kiểm tra log theo §13.

---

## 2. Sơ đồ kiến trúc

```
Internet ──HTTPS──> Cloudflare Tunnel (relay.cucmamxoi.com)
                        │
                        ▼
                   nginx :80 (container "web", publish ra host
                             127.0.0.1:18700 — xem §2.1)
                        │  • các prefix API (health/mcp/admin/queue/
                        │    threads/messages/me/assets/viewer/identity/
                        │    api/human + delivery*) ──> proxy api :3000
                        │  • còn lại ──> file tĩnh dashboard (build sẵn)
                        ▼
                   api :3000 (container "api", CHỈ trong mạng Docker,
                             KHÔNG publish cổng nào ra máy Windows)
                        │
                        ▼
                   postgres (container "postgres", CHỈ trong mạng Docker,
                             KHÔNG publish cổng nào ra máy Windows)
```

### 2.1 Thành phần đã chốt (khớp với Worker B — không tự đổi)

| Thành phần | Giá trị đã chốt |
|---|---|
| File Compose thử nghiệm | `docker-compose.trial.yml` (repo root, tách riêng với `docker-compose.yml` dev) |
| Service `postgres` | Image `postgres:16.16`, named volume `relay_trial_pgdata`, **không publish cổng** |
| Service `api` | **Không publish cổng ra host** — chỉ lắng nghe `:3000` trong mạng Docker `kanso-relay-trial-net`, tới được qua proxy nginx của service `web` |
| Service `web` | nginx phục vụ static build + reverse proxy, cổng `127.0.0.1:${WEB_HOST_PORT:-18700}:80` (chỉ localhost, mặc định host `18700`) |
| Network | `kanso-relay-trial-net` (riêng, khai báo tường minh trong Compose) |
| Volume | `relay_trial_pgdata` (tên thật trong Docker: `kanso-relay-trial-pgdata`) |
| Compose project | `kanso-relay-trial` (riêng, không đụng container/app hiện có) |

**Cổng host — vì sao là 18700 (Owner, 2026-12-08):** cổng `3000`
và `8080` trên máy Windows đã được dành cho các ứng dụng khác,
kể cả khi các ứng dụng đó chưa chạy, nên đợt thử nghiệm **không
dùng** hai cổng host này. Chỉ service `web` publish một cổng host
duy nhất (`127.0.0.1:18700`, nginx container `:80`); `api` (`:3000`
nội bộ) và `postgres` (`:5432` nội bộ) **không publish cổng nào**.
Cổng host của web nằm trong biến môi trường `WEB_HOST_PORT`
(mặc định `18700`, xem `.env.trial.example`): muốn đổi cổng host
thì chỉ cần sửa giá trị đó trong `.env.trial` rồi chạy lại
`up -d` — không sửa file Compose, không đổi cổng nội bộ của
container. Cloudflare Tunnel trỏ tới
`http://localhost:<WEB_HOST_PORT>` (mặc định
`http://localhost:18700`, §8).
| `restart` | `unless-stopped` cho cả 3 service |
| Database thử nghiệm | `kanso_relay_trial` |
| File env mẫu (commit vào repo) | `.env.trial.example` |
| File env thật (Owner tự tạo) | `.env.trial`, mode `600`, **KHÔNG commit** |

### 2.2 Biến môi trường API (đã chốt)

| Biến | Giá trị thử nghiệm |
|---|---|
| `PORT` | `3000` |
| `NODE_ENV` | `production` |
| `DATABASE_URL` | `postgres://kanso_relay:<mật-khẩu-DB>@postgres:5432/kanso_relay_trial` — **giá trị hiệu lực do `docker-compose.trial.yml` tự dựng** từ `DATABASE_PASSWORD` (mục `environment:` của service `api`); dòng `DATABASE_URL` trong `.env.trial` bị Compose ghi đè nên chỉ giữ đúng placeholder như file mẫu. Host `postgres` là tên service trong mạng Docker, không phải `localhost` |
| `MASTER_KEY` | 64 ký tự hex — giá trị Owner giữ (§5.1), không sinh mới ở đây |
| `CORS_ORIGINS` | `https://relay.cucmamxoi.com` — chỉ origin này, không `localhost`, không `*` |
| `TRUSTED_PROXY_HOPS` | `2` — chuỗi trial có 2 proxy append vào `X-Forwarded-For`: Cloudflare edge (append IP client thật) → cloudflared → nginx web (`$proxy_add_x_forwarded_for` append địa chỉ tunnel) → api. Rate limiter pre-auth lấy entry Cloudflare append làm IP client, bỏ qua prefix client tự khai (spoof được). Đổi topology thì đếm lại: khai cao hơn thực tế = tin entry spoof được, bypass được limit bằng cách xoay header; `0` = mọi client chung một budget theo container nginx. Mặc định trong code là `0` (không tin header) |

**Không có biến `JWT_SECRET` / `TOKEN_SECRET`.** Token là chuỗi
`kr_` ngẫu nhiên, server chỉ lưu SHA-256 hash của token
(`apps/api/src/auth/token.util.ts`, `docs/api/rest.md` §2). Đừng bịa
thêm biến secret nào. (Các tên placeholder dev-only cũ trong
`.env.example` đã được gỡ bỏ — biến thật duy nhất là `MASTER_KEY`.)

### 2.3 Web build-time

- `VITE_API_URL=${RELAY_PUBLIC_URL}` (`https://relay.cucmamxoi.com`),
  truyền lúc **build** image `web`.
- **Đổi URL là phải build lại image `web`.** Dashboard đã build cho
  URL này sẽ gọi API ở URL khác nếu build sai — triệu chứng xem
  §9.4 và `docs/deployment/operations.md` §9 ("Dashboard shows an
  error").
- Nginx proxy các prefix API sau tới `api:3000`: `/health`, `/mcp`,
  `/admin`, `/queue`, `/threads`, `/messages`, `/me` (exact),
  `/assets`, `/viewer`, `/identity`, `/api`, `/human` và S1 delivery
  (`/deliveries`, `/delivery-nodes`, `/delivery-registrations`,
  `/delivery-routes`, `/delivery-holds`). Mọi path còn lại phục vụ
  file tĩnh dashboard.

---

## 3. Chuẩn bị trên Windows

**Môi trường thực tế (Owner xác nhận 2026-12-08):** máy đã có sẵn
Git, Docker Engine, Docker Compose, WSL2 và Cloudflared; ổ C còn
trống 223GB. Đợt thử nghiệm cần dưới 10GB (image `postgres:16.16`,
image `api`/`web` sau build, build cache, distro Ubuntu, volume dữ
liệu thử nghiệm và backup) — dư hơn 20 lần. **Chỉ còn một việc cài
đặt: distro Ubuntu WSL riêng** (§3.2) — máy chưa có Ubuntu WSL
riêng. Các mục còn lại trong §3 chỉ là **kiểm tra nhanh 1 lệnh** để
xác nhận phiên bản; nếu kiểm tra fail thì dừng lại và báo — các công
cụ đã có sẵn, fail thường chỉ là service chưa chạy, không phải chưa
cài. Làm theo đúng thứ tự.

### Bước 3.1 — Kiểm tra Windows 11 (PowerShell)

```powershell
Get-ComputerInfo | Select-Object WindowsProductName, WindowsVersion, OsBuildNumber
```

- **Kết quả kỳ vọng:** `WindowsProductName` là `Windows 11 ...`.
- **Điều kiện dừng:** nếu là Windows 10, dừng lại và hỏi điều phối
  viên — tài liệu này viết cho Windows 11 + WSL2.

### Bước 3.2 — Kiểm tra WSL2 và cài distro Ubuntu riêng (PowerShell)

```powershell
wsl --status
wsl --list --verbose
```

- **Kết quả kỳ vọng:** `Default Version: 2`, và có một distro
  `Ubuntu` ở `VERSION 2`, `STATE Running` hoặc `Stopped`.
- **Nếu chưa có distro Ubuntu** (máy đã có WSL2 nhưng chưa có Ubuntu
  WSL riêng — đúng tình trạng hiện tại): cài riêng một distro Ubuntu
  (PowerShell, chạy với quyền admin nếu được hỏi):

```powershell
wsl --install -d Ubuntu
```

- Sau đó khởi động lại máy theo yêu cầu của lệnh, mở Ubuntu từ
  Start menu một lần để hoàn tất tạo user Ubuntu, rồi chạy lại
  lệnh kiểm tra ở trên — phải thấy `Ubuntu` ở `VERSION 2`.
- **Điều kiện dừng:** `wsl --status` báo lỗi virtualization chưa
  bật — bật Virtualization trong BIOS/UEFI rồi làm lại từ đầu bước
  này.

### Bước 3.3 — Kiểm tra Docker Desktop (PowerShell, rồi WSL2)

```powershell
docker --version
docker compose version
```

- **Kết quả kỳ vọng:** cả hai lệnh đều in ra số phiên bản, vd
  `Docker version 27.x.x` và `Docker Compose version v2.x.x`.
- **Nếu kiểm tra fail** (không in ra phiên bản): Docker đã có sẵn
  trên máy — fail thường chỉ vì Docker Desktop chưa chạy. Mở Docker
  Desktop trên Windows, chờ biểu tượng Docker báo "Engine running",
  rồi chạy lại lệnh kiểm tra. Trong Docker Desktop → Settings →
  General, mục "Use the WSL 2 based engine" phải được bật (mặc định
  đã bật). Không cài lại Docker Desktop.
- Kiểm tra Docker chạy được **từ trong WSL2**:

```bash
# WSL2
docker --version
docker ps
```

- **Kết quả kỳ vọng:** `docker ps` chạy không lỗi (in bảng rỗng
  cũng được). Nếu báo `Cannot connect to the Docker daemon`, mở
  Docker Desktop trên Windows, chờ engine chạy, rồi thử lại.
- **Điều kiện dừng:** Docker Desktop không khởi động được — ghi
  lại thông báo lỗi, dừng ở đây.

### Bước 3.4 — Kiểm tra Git (PowerShell và WSL2)

```powershell
git --version
```

```bash
# WSL2
git --version
```

- **Kết quả kỳ vọng:** cả hai đều in ra số phiên bản. Git đã có sẵn
  trên Windows (Owner xác nhận 2026-12-08).
- **Nếu kiểm tra fail** ở bên nào: dừng lại và báo — không cài lại
  Git. Fail thường chỉ là lỗi PATH hoặc WSL chưa thấy Git Windows,
  điều phối viên sẽ hướng dẫn cụ thể.

### Bước 3.5 — Kiểm tra cloudflared (PowerShell)

```powershell
cloudflared --version
```

- **Kết quả kỳ vọng:** in ra số phiên bản `cloudflared`.
- **Nếu kiểm tra fail:** dừng lại và báo — không cài lại
  cloudflared. Cloudflared đã có sẵn trên máy và Tunnel đã **đang
  hoạt động** cho Orca (xem §8). Bước này chỉ kiểm tra công cụ
  `cloudflared` có sẵn để quản lý tunnel, không cài lại hay sửa
  tunnel hiện có.
- **Điều kiện dừng:** không tìm được tunnel hiện có của Orca ở §8
  (không biết tên tunnel, không mở được Zero Trust dashboard) —
  dừng lại, ghi vào §15, hỏi điều phối viên trước khi chạm vào
  Tunnel.

### Bước 3.6 — Kiểm tra công cụ phụ trong WSL2

```bash
# WSL2
curl --version | head -1
jq --version
openssl version
```

- **Kết quả kỳ vọng:** `curl`, `jq`, `openssl` đều có.
- **Nếu thiếu cái nào:** cài bổ sung trong WSL2 bằng một lệnh duy
  nhất (chỉ cài cái thiếu — `curl`/`openssl` thường đã có sẵn
  trong Ubuntu, hay thiếu nhất là `jq`):

```bash
# WSL2
sudo apt update && sudo apt install -y curl jq openssl
```

- Không cần Node.js cho đợt này (token dùng giá trị Owner giữ,
  §7.1 — phương án dự phòng sinh token cũng có cách bằng
  `openssl`).

### Bước 3.7 — Ghi lại 3 container PostgreSQL Finance đang chạy (bắt buộc)

Máy đang có **3 container PostgreSQL của hệ thống Finance ĐANG HOẠT
ĐỘNG**. Trước khi chạy bất kỳ lệnh Docker nào khác, ghi lại danh
sách container đang chạy để làm mốc đối chiếu:

```bash
# WSL2
docker ps --format "table {{.Names}}\t{{.Image}}\t{{.Status}}"
```

- **Kết quả kỳ vọng:** thấy 3 container PostgreSQL của Finance
  đang `Up`, cùng các container khác (nếu có). **Ghi lại tên của
  3 container Finance** (vd vào sổ tay) — các bước §6.2 và §12.3
  sẽ đối chiếu lại với đúng danh sách này.
- **Điều kiện dừng:** không thấy đủ 3 container Finance đang chạy
  — dừng lại, ghi lại output `docker ps` đầy đủ, báo Hanah ngay.
  Không tự khởi động hay sửa container Finance.

**⛔ LỆNH CẤM — không bao giờ chạy trong đợt thử nghiệm này:**

| Lệnh cấm | Vì sao cấm |
|---|---|
| `docker system prune` / `docker container prune` / `docker volume prune` / `docker network prune` (kể cả kèm `-a`, `-f`) | Dọn dẹp toàn cục — có thể xóa container/volume/network của Finance |
| `docker compose down` không kèm `--env-file .env.trial -f docker-compose.trial.yml` | Không rõ project — có thể dừng nhầm stack khác |
| `docker compose down -v` | Xóa volume — chỉ dùng khi đã backup và Owner quyết hủy hẳn stack (§12.3) |
| `docker stop / rm / restart` với tên container không phải của trial (`postgres`, `api`, `web` trong project `kanso-relay-trial`) | Có thể dừng/xóa container Finance |
| `docker volume rm` / `docker network rm` với tên không phải `kanso-relay-trial-pgdata` / `kanso-relay-trial-net` | Có thể xóa volume/network của Finance |

Quy tắc chung: mọi lệnh Docker/Compose trong tài liệu này đều chỉ rõ
project trial (`--env-file .env.trial -f docker-compose.trial.yml`)
hoặc container trial. **Lệnh nào không ghi rõ project/container thì
không chạy.**

---

## 4. Lấy mã nguồn

**Thứ tự ưu tiên: (1) GitHub là nguồn mã chính thức** — clone từ
`kansoplant/kanso-relay` sau khi Hanah báo push xong; **(2) bundle
chỉ là bàn giao dự phòng** khi GitHub chưa sẵn sàng. Chỉ dùng MỘT
trong hai cách, không dùng cả hai.

### Cách chính — Clone từ GitHub (sau khi Hanah báo push xong)

- Chỉ làm cách này **sau khi Hanah xác nhận push lên
  `kansoplant/kanso-relay` đã xong**. Hiện tại push đang bị chặn
  (Muse GitHub App chưa có quyền ghi — xem `REMOTE.md` và
  `docs/deployment/production.md` §13 G-13; lỗi redirect
  `missing_state`), nên repo trên GitHub lúc này chỉ có 1 commit
  Initial với README trống — **chưa clone lúc này**, clone về sẽ
  thiếu toàn bộ mã nguồn.
- Khi Hanah đã báo push xong, clone trong WSL2:

```bash
# WSL2
cd ~
git clone https://github.com/kansoplant/kanso-relay.git kanso-relay
cd ~/kanso-relay
git log --oneline -3
git status
```

- **Kết quả kỳ vọng:** `git log` in ra commit đúng với commit Hanah
  ghi trong biên bản bàn giao; `git status` báo cây sạch
  (`nothing to commit, working tree clean`).
- Sau bước này sang §4.3 (vị trí clone) rồi §4.4 (kiểm tra file).

### Phương án dự phòng — Bundle (dùng khi GitHub chưa sẵn sàng)

Mã nguồn đến tay Owner bằng **file bundle** do Hanah bàn giao. Chỉ
dùng cách này khi Hanah chưa báo push xong.

### Bước 4.1 — Nhận file bundle

- File có tên cố định: `kanso-relay-main-windows-trial.bundle`
  (tên ổn định, không đổi theo commit — nội dung bundle luôn là
  main mới nhất tại thời điểm bàn giao; commit chứa trong bundle
  được ghi trong biên bản bàn giao của Hanah).
- Lưu file vào thư mục home của WSL2 trước khi clone (vd copy file
  từ Windows vào `~` trong WSL2; có thể kéo-thả qua đường dẫn
  `\\wsl$\Ubuntu\home\<user-ubuntu>\` trong File Explorer).

### Bước 4.2 — Clone từ bundle (WSL2)

```bash
# WSL2
cd ~
git clone ~/kanso-relay-main-windows-trial.bundle kanso-relay
cd ~/kanso-relay
git log --oneline -3
git status
```

- **Kết quả kỳ vọng:** `git log` in ra commit đúng với commit ghi
  trong biên bản bàn giao của Hanah; `git status` báo cây sạch
  (`nothing to commit, working tree clean`).
- Sau bước này làm việc như repo bình thường (`git log`, `git
  status`, `git diff` đều dùng được).

### Bước 4.3 — Vị trí clone (quan trọng)

- **Clone vào thư mục home của WSL2 (`~/kanso-relay`).**
- **KHÔNG để repo dưới `/mnt/c` (ổ Windows):** Docker build đọc
  source qua filesystem Windows sẽ chậm rõ rệt và dễ lỗi quyền
  file. Nếu đã lỡ clone dưới `/mnt/c`, xóa đi và clone lại vào `~`.

### Bước 4.4 — Kiểm tra file của stack thử nghiệm

```bash
# WSL2, trong ~/kanso-relay
ls -la docker-compose.trial.yml .env.trial.example
ls apps/api/Dockerfile apps/web/Dockerfile
ls apps/api/docker-entrypoint.sh apps/web/nginx.trial.conf
```

- **Kết quả kỳ vọng:** cả 6 file đều tồn tại (đã có trong repo từ
  main `03c9e25`, Worker B merge xong; `docker compose config`
  đã được Worker B kiểm tra bằng Compose v5.8.1 — chỉ kiểm tra
  YAML/interpolation, chưa phải chạy stack thật).
- **Điều kiện dừng:** thiếu bất kỳ file nào — **dừng lại, hỏi điều
  phối viên**. Không tự tạo file thay thế.
- Kiểm tra thêm: file `.env.trial.example` phải **chỉ chứa
  placeholder**, không chứa secret thật. Nếu thấy giá trị thật
  trong file mẫu, dừng lại và báo điều phối viên.

---

## 5. Tạo secret và file `.env.trial`

### Bước 5.1 — Dùng `MASTER_KEY` Owner giữ (không sinh mới)

`MASTER_KEY` do Owner giữ — **không sinh mới ở đây**. Đây là key mã
hóa toàn bộ nội dung tin nhắn (AES-256-GCM), 64 ký tự hex (32 byte).
Điền giá trị Owner giữ vào `.env.trial` ở §5.3 (biến `MASTER_KEY`).
- **Cảnh báo:**
  - **Mất key là mất toàn bộ nội dung tin nhắn, không khôi phục
    được.** Backup (§11) **không chứa** master key.
  - **Không có cơ chế xoay key** (production.md §1 D-2) — key này
    dùng suốt đợt thử nghiệm; muốn đổi key phải tạo lại database
    mới.
  - Giữ key ở nơi an toàn do Owner tự chọn (vd trình quản lý mật
    khẩu), **không dán vào chat, ticket hay tài liệu, không gửi cho
    Hanah**.
- **Phương án dự phòng** (chỉ khi Owner chưa có giá trị nào): sinh
  mới bằng một lệnh trong WSL2 — `openssl rand -hex 32` — rồi lưu
  ngay vào nơi an toàn; từ đó Owner là người giữ key này.

### Bước 5.2 — Sinh mật khẩu database (WSL2)

```bash
# WSL2
openssl rand -hex 32
```

- **Kết quả kỳ vọng:** một chuỗi 64 ký tự hex khác với `MASTER_KEY`.
- Mật khẩu này chỉ dùng trong `DATABASE_URL` và cho `pg_dump` (§11).

### Bước 5.3 — Tạo `.env.trial` (WSL2)

```bash
# WSL2, trong ~/kanso-relay
cp .env.trial.example .env.trial
chmod 600 .env.trial
```

Mở `.env.trial` bằng editor (vd `nano .env.trial`) và điền các giá
trị thật. Mẫu nội dung — **khớp đúng `.env.trial.example` trong
repo** (tên biến `DATABASE_PASSWORD` / `DATABASE_NAME`, không phải
`POSTGRES_*`):

```dotenv
# --- API ---
PORT=3000
NODE_ENV=production
DATABASE_URL=postgres://kanso_relay:<mat-khau-DB-buoc-5.2>@postgres:5432/kanso_relay_trial
MASTER_KEY=<gia-tri-MASTER_KEY-Owner-giu-buoc-5.1>
CORS_ORIGINS=https://relay.cucmamxoi.com
# --- PostgreSQL (service postgres trong docker-compose.trial.yml) ---
DATABASE_PASSWORD=<mat-khau-DB-buoc-5.2>
DATABASE_NAME=kanso_relay_trial
# --- Web (build-time, xem §6.2) ---
RELAY_PUBLIC_URL=https://relay.cucmamxoi.com
# --- Web host port (xem §2.1) ---
# Cổng host duy nhất stack publish (127.0.0.1). Mặc định 18700 vì
# host 3000 và 8080 đã dành cho ứng dụng khác. Đổi số này để đổi
# cổng host; Tunnel trỏ tới http://localhost:<WEB_HOST_PORT>.
WEB_HOST_PORT=18700
```

Lưu ý:

- `DATABASE_URL` dùng host `postgres` (tên service trong mạng
  Docker), không dùng `localhost` — API chạy trong container, nhìn
  database qua tên service. Giá trị **hiệu lực** của `DATABASE_URL`
  do `docker-compose.trial.yml` tự dựng từ `DATABASE_PASSWORD`
  (mục `environment:` của service `api` ghi đè dòng `DATABASE_URL`
  trong `.env.trial`) — vì vậy **mật khẩu phải điền đúng ở
  `DATABASE_PASSWORD`**; hai chỗ phải dùng cùng một mật khẩu.
- `CORS_ORIGINS` và `RELAY_PUBLIC_URL` phải là **cùng một**
  `https://relay.cucmamxoi.com` (đã chốt 2026-12-08, §15).
- **Không có `JWT_SECRET` / `TOKEN_SECRET`** — xem §2.2.

### Bước 5.4 — Kiểm tra `.env.trial` không bị commit (WSL2)

```bash
# WSL2, trong ~/kanso-relay
git status --short
```

- **Kết quả kỳ vọng:** `.env.trial` **không** xuất hiện trong
  `git status` (vì đã được gitignore).
- **Điều kiện dừng:** nếu `git status` hiện `.env.trial` là file
  chưa track — **dừng lại, không commit gì cả**, báo điều phối
  viên. (`.gitignore` đã có dòng `.env.trial` từ main `03c9e25`
  do Worker B bổ sung; lệnh kiểm tra này là tuyến phòng thủ cuối.)
- **Không bao giờ** chạy `git add .env.trial`, không dán nội dung
  file này vào chat/ticket.

---

## 6. Build và chạy stack

Mọi lệnh Compose trong tài liệu này đều có dạng đầy đủ:

```bash
docker compose --env-file .env.trial -f docker-compose.trial.yml <lệnh>
```

Lý do: Compose mặc định chỉ đọc file `.env`, không tự đọc
`.env.trial` — thiếu `--env-file .env.trial` là stack chạy sai
biến môi trường. Chạy mọi lệnh từ thư mục `~/kanso-relay` trong WSL2.

### Bước 6.1 — Kiểm tra file Compose hợp lệ (WSL2)

```bash
# WSL2, trong ~/kanso-relay
docker compose --env-file .env.trial -f docker-compose.trial.yml config
```

- **Kết quả kỳ vọng:** in ra cấu hình đã resolve, không báo lỗi;
  kiểm tra bằng mắt: 3 service `postgres`, `api`, `web`; database
  `kanso_relay_trial`; `api` KHÔNG có mục `ports` (không publish
  cổng ra host); `web` chỉ bind `127.0.0.1:18700` (mặc định
  `WEB_HOST_PORT`, xem §2.1); `postgres` không có mục `ports`.
  Network `kanso-relay-trial-net`, volume
  `kanso-relay-trial-pgdata`, project `kanso-relay-trial`.
- **Điều kiện dừng:** `config` báo lỗi, hoặc cấu hình resolve ra
  khác với §2 (sai cổng, sai tên database, postgres bị publish
  cổng) — dừng lại, hỏi điều phối viên, không sửa file Compose
  theo ý mình.

### Bước 6.2 — Build và chạy (WSL2)

**Trước khi chạy `up`: đối chiếu lại với danh sách §3.7** — chạy
`docker ps --format "table {{.Names}}\t{{.Image}}\t{{.Status}}"`
và xác nhận 3 container PostgreSQL Finance vẫn đang chạy. Nếu thiếu
container nào thì **DỪNG LẠI, không chạy `up`**, ghi lại output đầy
đủ và báo Hanah ngay.

```bash
# WSL2, trong ~/kanso-relay
docker compose --env-file .env.trial -f docker-compose.trial.yml up -d --build
```

- **Kết quả kỳ vọng:** cả 3 service build xong và chạy nền
  (`Started` / `Running`). Lần đầu build sẽ lâu (tải image
  `postgres:16.16`, build `api` và `web`) — chờ cho lệnh kết thúc,
  không ngắt giữa chừng.
- **Lưu ý build lại web:** `VITE_API_URL` là build-time
  (`${RELAY_PUBLIC_URL}`). Nếu sau này đổi subdomain, phải chạy
  lại `up -d --build` để build lại image `web` (§2.3).

### Bước 6.3 — Kiểm tra trạng thái và log (WSL2)

```bash
# WSL2, trong ~/kanso-relay
docker compose --env-file .env.trial -f docker-compose.trial.yml ps
docker compose --env-file .env.trial -f docker-compose.trial.yml logs --tail=50 api
docker compose --env-file .env.trial -f docker-compose.trial.yml logs --tail=20 postgres
```

- **Kết quả kỳ vọng:** `ps` hiện cả 3 container `Up`
  (postgres `healthy` nếu có healthcheck); log `api` không có
  dòng `ERROR` và có dấu hiệu API đã lắng nghe trên cổng 3000;
  log `postgres` báo `ready to accept connections`.
- **Điều kiện dừng:** container nào `Exited` hoặc restart liên tục
  — xem log đầy đủ của container đó rồi dừng ở đây:

```bash
docker compose --env-file .env.trial -f docker-compose.trial.yml logs api
```

### Bước 6.4 — Migration: entrypoint tự chạy, kiểm tra đã áp dụng đủ 3 migration

Migration **tự chạy khi container `api` khởi động**: entrypoint
`apps/api/docker-entrypoint.sh` chạy migration từ JS đã biên dịch
(`typeorm -d dist/database/data-source.js migration:run` — image
runtime prod-only, không có ts-node) rồi mới chạy `node dist/main.js`
(Compose chờ `postgres` healthy rồi mới start `api`). Owner **không
chạy migration bằng tay** — chỉ kiểm tra kết quả:

1. Kiểm tra bảng `migrations` trong database thử nghiệm (WSL2):

```bash
# WSL2, trong ~/kanso-relay
docker compose --env-file .env.trial -f docker-compose.trial.yml exec postgres \
  psql -U kanso_relay -d kanso_relay_trial -c "SELECT * FROM migrations ORDER BY timestamp;"
```

- **Kết quả kỳ vọng:** 3 dòng, tương ứng 3 migration M1–M2
  (theo `docs/deployment/production.md` §5.6):
  `20261207210000-Init`, `20261207220000-Allowlist`,
  `20261207233000-RenewalCount`.
- **Nếu đủ 3 dòng:** migration đã chạy — sang §6.5.
- **Nếu thiếu dòng hoặc bảng `migrations` không tồn tại:** xem
  log `api` — entrypoint in `Running database migrations...`
  trước khi start; lỗi migration làm container `api` thoát hoặc
  restart liên tục. **Dừng lại, hỏi điều phối viên** — không tự
  chạy migration hay sửa schema bằng tay. Tuyệt đối không
  bật `synchronize: true` (quy định repo, `AGENTS.md`).

2. Kiểm tra nhanh schema (WSL2):

```bash
docker compose --env-file .env.trial -f docker-compose.trial.yml exec postgres \
  psql -U kanso_relay -d kanso_relay_trial -c "\dt"
```

- **Kết quả kỳ vọng:** có các bảng `agents`, `agent_tokens`,
  `threads`, `thread_members`, `messages`, `queue_entries`,
  `processed_events`, `audit_logs`, `migrations`.

### Bước 6.5 — Kiểm tra API từ trong WSL2 (chưa qua Tunnel)

```bash
# WSL2 — 18700 là WEB_HOST_PORT mặc định (§2.1); nếu đã đổi
# WEB_HOST_PORT thì dùng đúng cổng đó thay cho 18700
curl -s http://127.0.0.1:18700/health
```

- **Kết quả kỳ vọng:**

```json
{"status":"ok","version":"0.1.0","uptimeSeconds":...,"database":"ok","queueDepth":0,"deadLetterCount":0,"timestamp":"..."}
```

- `status` phải là `ok` và `database` phải là `ok`. Lưu ý:
  `status: degraded` kèm `database: error` vẫn trả HTTP 200 —
  đó là **lỗi**, không phải khỏe (production.md §9.1,
  operations.md §2.1).
- **Điều kiện dừng:** `/health` không trả `ok` trong vòng 60 giây
  sau khi API chạy — xem log `api` (§6.3), kiểm tra
  `DATABASE_URL` trong `.env.trial` (chỉ kiểm tra host/port/db,
  **không in mật khẩu**), rồi xem bảng rollback §13. Không làm
  tiếp §7 khi `/health` chưa `ok`.

---

## 7. Tạo admin token đầu tiên (SQL tay) và test agent

Theo `docs/deployment/production.md` §5.4 bước 3: repo **không có**
bootstrap CLI hay seed script, nên admin agent + token đầu tiên phải
tạo bằng SQL trực tiếp, **chỉ làm một lần này**. Token dùng giá trị
Owner giữ (§7.1). Sau đó mọi agent / token khác đều cấp qua API
(§7.4), không bao giờ dùng SQL nữa.

### Bước 7.1 — Dùng Admin Token Owner giữ (không sinh mới)

Admin Token đầu tiên do Owner giữ — **không sinh mới ở đây**. Token
có dạng `kr_` + 64 ký tự hex (vd `kr_9f2c7a1b...`).

- Đặt biến shell cho các bước sau (chỉ trong terminal hiện tại,
  không ghi vào file):

```bash
# WSL2 — thay <token-Admin-Owner-giu> bằng token thật Owner giữ
ADMIN_TOKEN='<token-Admin-Owner-giu>'
```

- Token plaintext **chỉ dùng được một lần này** — server chỉ lưu
  SHA-256 hash, không đọc lại được. Giữ token ở nơi an toàn (cùng
  chỗ với `MASTER_KEY`, §5.1). **Không dán token vào chat/ticket,
  không gửi cho Hanah.**
- **Phương án dự phòng** (chỉ khi Owner chưa có token nào): sinh
  mới bằng một trong hai lệnh trong WSL2, rồi lưu ngay vào nơi an
  toàn — từ đó Owner là người giữ token này:

```bash
# WSL2 — chỉ dùng khi chưa có token; chọn MỘT trong hai lệnh
node -e "console.log('kr_'+require('crypto').randomBytes(32).toString('hex'))"
echo -n "kr_$(openssl rand -hex 32)"
```

### Bước 7.2 — Tạo agent admin + token bằng SQL (WSL2)

Tính hash SHA-256 và tiền tố (7 ký tự đầu) của token:

```bash
# WSL2
ADMIN_HASH=$(printf '%s' "$ADMIN_TOKEN" | sha256sum | awk '{print $1}')
ADMIN_PREFIX=${ADMIN_TOKEN:0:7}
echo "prefix: $ADMIN_PREFIX"
echo "hash: $ADMIN_HASH"
```

- **Kết quả kỳ vọng:** `prefix` dạng `kr_xxxx` (7 ký tự), `hash`
  là 64 ký tự hex.

Chạy SQL trong container `postgres` (lệnh này chỉ insert, không in
token ra màn hình):

```bash
# WSL2, trong ~/kanso-relay
docker compose --env-file .env.trial -f docker-compose.trial.yml exec postgres \
  psql -U kanso_relay -d kanso_relay_trial \
  -c "INSERT INTO agents (handle, display_name, status) VALUES ('muse-hanah', 'Hanah — Chief Agent', 'active') RETURNING id;"
```

- **Kết quả kỳ vọng:** một dòng `id` (UUID) được trả về. Ghi lại
  UUID này làm `ADMIN_AGENT_ID`:

```bash
# WSL2 — thay <uuid-vua-tra-ve> bằng UUID thật
ADMIN_AGENT_ID='<uuid-vua-tra-ve>'
```

```bash
# WSL2, trong ~/kanso-relay
docker compose --env-file .env.trial -f docker-compose.trial.yml exec postgres \
  psql -U kanso_relay -d kanso_relay_trial \
  -c "INSERT INTO agent_tokens (agent_id, token_hash, token_prefix, scope) VALUES ('$ADMIN_AGENT_ID', '$ADMIN_HASH', '$ADMIN_PREFIX', 'admin');"
```

- **Kết quả kỳ vọng:** `INSERT 0 1`.
- **Điều kiện dừng:** lỗi `duplicate key` (handle đã tồn tại) —
  nghĩa là admin agent đã được tạo trước đó; kiểm tra bằng
  `SELECT id, handle FROM agents;` và không insert trùng. Nếu
  token đã tạo mà bị mất plaintext, **không có cách đọc lại** —
  phải dùng token khác (xem phương án dự phòng ở §7.1) và insert thêm một dòng
  token cho cùng agent.

### Bước 7.3 — Verify admin token qua `/me` (WSL2)

```bash
# WSL2 — 18700 là WEB_HOST_PORT mặc định (§2.1)
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" http://127.0.0.1:18700/me
```

- **Kết quả kỳ vọng:**

```json
{"agentId":"...","handle":"muse-hanah","scope":"admin","status":"active"}
```

- **Điều kiện dừng:** `401` = token sai, token hết hạn, hoặc
  không có token — kiểm tra lại §7.1–§7.2 (hash phải tính trên
  đúng token, không thừa ký tự xuống dòng — dùng `printf '%s'`,
  không dùng `echo`). `403` = token **bị thu hồi** hoặc agent bị
  suspend — kiểm tra bảng `agent_tokens` / `agents`. Phân biệt
  này đã được Worker C kiểm chứng: token sai → 401, token bị
  revoke → 403.

### Bước 7.4 — Tạo test agent + token messaging qua API (WSL2)

Từ đây dùng API, không dùng SQL nữa. Đặt biến:

```bash
# WSL2 — 18700 là WEB_HOST_PORT mặc định (§2.1)
export RELAY_LOCAL=http://127.0.0.1:18700
```

Tạo hai test agent (handle phải duy nhất, dùng tiền tố `test-` rõ
ràng để không nhầm với agent thật):

```bash
# WSL2
curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"handle":"test-sender","displayName":"Smoke Test Sender"}' $RELAY_LOCAL/admin/agents
# kỳ vọng: 201 — ghi lại "id" làm SENDER

curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"handle":"test-receiver","displayName":"Smoke Test Receiver"}' $RELAY_LOCAL/admin/agents
# kỳ vọng: 201 — ghi lại "id" làm RECEIVER
```

```bash
# WSL2 — thay <id-that> bằng id thật vừa nhận
SENDER='<id-test-sender>'
RECEIVER='<id-test-receiver>'
```

Cấp token `messaging` cho mỗi agent (plaintext chỉ hiện một lần —
lưu vào biến shell, không ghi vào file):

```bash
# WSL2
SENDER_TOKEN=$(curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"scope":"messaging"}' $RELAY_LOCAL/admin/agents/$SENDER/tokens | jq -r '.token')
RECEIVER_TOKEN=$(curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"scope":"messaging"}' $RELAY_LOCAL/admin/agents/$RECEIVER/tokens | jq -r '.token')
echo "sender token prefix: ${SENDER_TOKEN:0:7}"
echo "receiver token prefix: ${RECEIVER_TOKEN:0:7}"
```

- **Kết quả kỳ vọng:** hai prefix dạng `kr_xxxx`. Nếu `jq -r
  '.token'` trả về `null`, đọc lại response đầy đủ (không có
  `jq` thì bỏ pipe `| jq ...` và đọc JSON trực tiếp).
- **Điều kiện dừng:** `403` = token admin không có quyền (kiểm tra
  §7.3); `404` = sai agent id; `422` = body sai định dạng.
  Rate limit: token agent 60 req/phút, token admin 120 req/phút
  (rest.md §2, ADR-0015) — `429` nghĩa là gọi quá nhanh, chờ rồi
  gọi lại, không tăng giới hạn.

---

## 8. Cấu hình Cloudflare Tunnel

Tunnel của Relay là **hostname mới** trên tunnel hiện có (hoặc
tunnel riêng — Owner quyết, xem §15). Tunnel trỏ tới
`http://localhost:18700` (nginx `web` — 18700 là `WEB_HOST_PORT`
mặc định, §2.1), **không** trỏ thẳng tới `api:3000`.

### ⚠️ Quy tắc bất di bất dịch

- **CHỈ ADD hostname mới** (`relay.cucmamxoi.com`).
- **TUYỆT ĐỐI KHÔNG sửa, không xóa** hostname hay ingress rule
  hiện có của Orca. Không sửa thứ tự các rule hiện có, không động
  vào rule catch-all cuối cùng của Orca.
- Trước khi sửa gì, **chụp màn hình / ghi lại** danh sách Public
  Hostnames và ingress rules hiện có để đối chiếu sau.

Chọn **một** trong hai cách dưới đây (cách A dễ kiểm tra bằng mắt;
cách B dùng khi tunnel đang chạy bằng file `config.yml`).

### Cách A — Cloudflare Zero Trust Dashboard

1. Mở [Cloudflare Zero Trust](https://one.dash.cloudflare.com/)
   → **Networks** → **Tunnels** → chọn tunnel hiện có (tên tunnel
   ghi ở §15).
2. Tab **Public Hostname** → **Add a public hostname**.
3. Điền:
   - **Subdomain:** `relay` (phần trước `cucmamxoi.com`).
   - **Domain:** chọn `cucmamxoi.com` trong danh sách.
   - **Service Type:** `HTTP`.
   - **URL:** `localhost:18700`.
4. **Save hostname.** Không chạm vào các hostname đã có trong danh
   sách.
5. **Kết quả kỳ vọng:** hostname mới `relay.cucmamxoi.com` xuất hiện
   trong danh sách, trạng thái Healthy; các hostname của Orca vẫn
   nguyên vẹn, không đổi.
6. Chờ 1–2 phút cho DNS/Tunnel nhận rule mới, rồi sang §9.

### Cách B — File `config.yml` + restart cloudflared

Dùng khi tunnel trên máy đang chạy bằng file cấu hình (thường ở
`%USERPROFILE%\.cloudflared\config.yml` trên Windows).

1. **Sao lưu file cấu hình trước:**

```powershell
Copy-Item "$env:USERPROFILE\.cloudflared\config.yml" "$env:USERPROFILE\.cloudflared\config.yml.bak-2026-12-08"
```

2. Mở `config.yml`, **chỉ thêm** một rule mới cho Relay **trước**
   rule catch-all cuối cùng, giữ nguyên toàn bộ rule của Orca:

```yaml
ingress:
  # --- Các rule hiện có của Orca: GIỮ NGUYÊN, không sửa, không xóa ---
  - hostname: relay.cucmamxoi.com
    service: http://localhost:18700
  - service: http_status:404
```

   - `tunnel:` (UUID) và `credentials-file:` trong file **không
     đổi**.
   - Rule catch-all (`http_status:404`) phải luôn là rule cuối
     cùng.
3. Kiểm tra YAML hợp lệ:

```powershell
cloudflared tunnel --config "$env:USERPROFILE\.cloudflared\config.yml" ingress validate
```

   - **Kết quả kỳ vọng:** không báo lỗi.
4. Restart service cloudflared (PowerShell, admin):

```powershell
Restart-Service cloudflared
```

   (Nếu tên service khác, kiểm tra bằng `Get-Service
   *cloudflare*` rồi restart đúng tên đó. Hoặc restart qua ứng
   dụng Services: tìm service Cloudflared → Restart.)
5. **Kết quả kỳ vọng:** service chạy lại bình thường; kiểm tra
   rule mới đã nhận bằng §9. Nếu service không chạy lại được,
   khôi phục file `.bak` và restart lại, rồi dừng ở đây.

### Sau khi cấu hình xong (cả hai cách)

- **Không** mở cổng nào trên firewall Windows hay router cho đợt
  thử nghiệm này: API không publish cổng ra host, web chỉ bind
  `127.0.0.1:18700` (§2.1) — internet chỉ vào được qua Tunnel.
- Nếu `cloudflared` chưa từng chạy tunnel nào trên máy (không có
  tunnel hiện có), dừng lại và ghi vào §15 — việc tạo tunnel mới
  hoàn toàn là bước riêng, không làm trong tài liệu này.

---

## 9. Kiểm tra qua Tunnel

Đặt biến (WSL2 — dùng cho cả §9 và §10):

```bash
# WSL2 — subdomain thử nghiệm đã chốt 2026-12-08: relay.cucmamxoi.com
export RELAY=https://relay.cucmamxoi.com
```

Mọi kiểm tra dưới đây đều gọi qua `https://relay.cucmamxoi.com` (qua
Tunnel), không gọi `localhost:18700` nữa.

### Bước 9.1 — `/health` qua Tunnel (không cần auth)

```bash
# WSL2
curl -s $RELAY/health
```

- **Kết quả kỳ vọng:** giống §6.5:

```json
{"status":"ok","version":"0.1.0","uptimeSeconds":...,"database":"ok","queueDepth":0,"deadLetterCount":0,"timestamp":"..."}
```

- `status: ok`, `database: ok`. `degraded` + `database: error`
  (dù HTTP 200) vẫn là **lỗi** — xem §13.

### Bước 9.2 — `/me` với admin token

```bash
# WSL2
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" $RELAY/me
```

- **Kết quả kỳ vọng:** `{"agentId":"...","handle":"muse-hanah","scope":"admin","status":"active"}` (giống §7.3).

### Bước 9.3 — `/me` với token sai → 401

```bash
# WSL2
curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer kr_bad" $RELAY/me
```

- **Kết quả kỳ vọng:** `401`.
- Phân biệt: token sai hoặc không có token → `401`; token **bị
  thu hồi** gọi `/me` → `403` (đã kiểm chứng — Worker C). Nếu
  nhận `403` ở bước này trong lúc kiểm tra token revoke, đó là
  hành vi đúng, không phải lỗi.

### Bước 9.4 — Dashboard → 200

```bash
# WSL2
curl -s -o /dev/null -w "%{http_code}\n" $RELAY/
```

- **Kết quả kỳ vọng:** `200` (HTML của dashboard).
- Mở `https://relay.cucmamxoi.com/` bằng trình duyệt: dashboard hiện lên,
  đăng nhập bằng admin token được.
- **Lưu ý phạm vi kiểm chứng:** bước này (dashboard trả 200 qua
  Tunnel) và mọi kiểm chứng qua Tunnel/TLS/systemd/hook thật
  **chỉ làm được trên máy Windows của Owner** — không suy ra từ
  kết quả kiểm chứng local của Worker C (local đã pass: 3 test
  script 44 assertions, probe §11 bước 1–10 + 12, MCP + 8 trường
  hợp lỗi, health-poll, backup/restore + giải mã sau restore).
  Nếu dashboard qua Tunnel fail trong khi `curl` local ở §6.5 vẫn
  `ok`, lỗi nằm ở Tunnel/nginx chứ không phải ở API.
- **Nếu dashboard báo lỗi / trang trắng:** kiểm tra tab Network
  của trình duyệt — API call đang đi tới URL nào. Nếu gọi sai host
  thì `VITE_API_URL` lúc build sai (§2.3) — build lại image `web`
  với đúng `RELAY_PUBLIC_URL` rồi `up -d --build` lại (§6.2).

### Bước 9.5 — Kiểm tra MCP qua Tunnel

Theo `docs/api/mcp.md`: MCP dùng **Streamable HTTP**, endpoint duy
nhất `POST /mcp`, mọi request (kể cả `initialize`) cần header
`Authorization: Bearer <token>`, và client **bắt buộc** gửi header
`Accept` chứa cả `application/json` và `text/event-stream` (thiếu
→ `406`). Server hỗ trợ các MCP version `2025-11-25`,
`2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07`; server
echo đúng version client gửi khi được hỗ trợ.

**Bước 9.5.1 — `initialize` handshake (câu lệnh đã kiểm chứng
đúng — Worker C, dùng nguyên văn):**

```bash
# WSL2 — dùng RECEIVER_TOKEN (token messaging của test-receiver, §7.4)
curl -s -X POST $RELAY/mcp \
  -H "Authorization: Bearer $RECEIVER_TOKEN" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -H "MCP-Protocol-Version: 2025-11-25" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"trial-verify","version":"0.1.0"}}}'
```

- **Kết quả kỳ vọng:** HTTP 200, đúng response này:

```json
{"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"kanso-relay","version":"0.1.0"}},"jsonrpc":"2.0","id":1}
```

**Bước 9.5.2 — Gọi tool `whoami`:**

```bash
# WSL2
curl -s -X POST $RELAY/mcp \
  -H "Authorization: Bearer $RECEIVER_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2025-11-25" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"whoami","arguments":{}}}'
```

- **Kết quả kỳ vọng:** HTTP 200, `result.content[0].text` là JSON
  chứa `{"agentId":"...","handle":"test-receiver","scope":"messaging","status":"active"}`,
  `isError: false` — tool trả đúng handle / scope / status của
  agent gọi.
- Lưu ý (đã kiểm chứng): token admin **cũng gọi được `whoami`**,
  nhưng gọi `send_message` bằng admin token trả
  `isError: true` với mã `FORBIDDEN` (mcp.md §2, ADR-0010) — đó
  là hành vi đúng, không phải lỗi. Vì vậy bước này dùng token
  messaging của test-receiver.

**Bước 9.5.3 — Đọc lỗi thường gặp:**

| Triệu chứng | Nguyên nhân | Cách xử lý |
|---|---|---|
| `401` (JSON-RPC error `code: -32000`, `data.code: UNAUTHORIZED`) | Token sai / hết hạn, hoặc không có token | Kiểm tra lại token (§7.4), cấp token mới nếu cần |
| `403` (JSON-RPC error `code: -32000`, `data.code: FORBIDDEN`) | Token **bị thu hồi** hoặc agent bị suspend | Token đã revoke không dùng lại được — cấp token mới (§7.4) |
| `406` | Thiếu header `Accept: application/json, text/event-stream` | Thêm đủ cả hai giá trị vào header `Accept` |
| `404` (sai path) | Gọi sai path (vd `/api/mcp`, thiếu `/mcp`) hoặc nginx chưa proxy `/mcp` | Kiểm tra URL; kiểm tra `apps/web/nginx.trial.conf` có proxy `/mcp` tới `api:3000` (§2.3) |
| Timeout / `502` / `503` qua Tunnel | Tunnel chưa route hostname mới, hoặc `web`/`api` chưa chạy | Chờ 1–2 phút rồi thử lại; kiểm tra `docker compose ps` (§6.3) và trạng thái hostname trong Zero Trust dashboard (§8); kiểm tra `cloudflared` đang chạy |
| `429` | Vượt rate limit (agent 60 / admin 120 req/phút, REST+MCP chung) | Chờ rồi gọi lại, không tăng giới hạn |
| JSON-RPC `-32601 Method not found` | Gọi method/tool không tồn tại | Kiểm tra tên method (`initialize`, `tools/call`) và tên tool (`whoami`, ...) theo mcp.md §3 |

- **Điều kiện dừng:** `initialize` hoặc `whoami` fail sau khi đã
  đối chiếu bảng trên — ghi lại request/response đầy đủ, dừng ở
  đây, báo điều phối viên. Câu lệnh MCP ở §9.5.1–§9.5.2 đã được
  Worker C kiểm chứng đúng trên máy local (MCP + 8 trường hợp
  lỗi); phần **chưa kiểm chứng** là chạy chúng **qua Tunnel** trên
  máy Windows của Owner (ghi chú đầu tài liệu).

---

## 10. Kiểm tra end-to-end (theo production.md §11)

Chạy toàn bộ bằng `curl` từ WSL2, qua `$RELAY` (Tunnel). Toàn bộ
dữ liệu là giả lập (handle `test-*`, nội dung "smoke test — ignore"),
không dùng tin thật.

### Bước 10.1 — Tạo thread DM và gửi tin

```bash
# WSL2 — cần SENDER_TOKEN, RECEIVER_TOKEN, SENDER, RECEIVER từ §7.4
THREAD=$(curl -s -X POST -H "Authorization: Bearer $SENDER_TOKEN" -H "Content-Type: application/json" \
  -d '{"kind":"dm","memberHandles":["test-receiver"]}' $RELAY/threads | jq -r '.id')
echo "thread: $THREAD"
# kỳ vọng: 201, THREAD là UUID

# Sinh idempotencyKey (UUID v4) — dùng MỘT key cho cả bước gửi và bước gửi trùng
MSG_KEY=$(cat /proc/sys/kernel/random/uuid)
echo "idempotencyKey: $MSG_KEY"

MSG=$(curl -s -X POST -H "Authorization: Bearer $SENDER_TOKEN" -H "Content-Type: application/json" \
  -d "{\"text\":\"smoke test — ignore\",\"idempotencyKey\":\"$MSG_KEY\"}" $RELAY/threads/$THREAD/messages | jq -r '.messageId')
echo "message: $MSG"
# kỳ vọng: 201 {"messageId":"...","status":"queued",...}
```

- **Điều kiện dừng:** `404` = thread không tồn tại / sender không
  phải thành viên; `422` = thiếu `idempotencyKey`, text rỗng/vượt
  256 KiB; `403` = allowlist chặn (mặc định sender chưa có dòng
  allowlist nào thì được nhắn mọi agent active — rest.md §5.10).

### Bước 10.2 — Receiver thấy pending, claim rồi ack

```bash
# WSL2
curl -s -H "Authorization: Bearer $RECEIVER_TOKEN" $RELAY/queue
# kỳ vọng: 1 pending entry, messageId == MSG

CLAIM=$(curl -s -X POST -H "Authorization: Bearer $RECEIVER_TOKEN" -H "Content-Type: application/json" \
  -d '{}' $RELAY/queue/claim)
echo "$CLAIM" | jq '{batchId, count, leaseSeconds}'
# kỳ vọng: 200, lease 300 giây. Shape thực tế (đã kiểm chứng — Worker C):
# {"batchId":"...","leaseSeconds":300,"leasedUntil":"...","entries":[{...,"id":"<entry-id>",...}],
#  "messages":[{...,"text":"smoke test — ignore",...}],"count":1}
# Lưu ý: production.md §11 ghi "batch_id + entry_ids" là cách viết cũ —
# response thật trả "batchId" + mảng "entries[]" (mỗi entry có "id") + mảng "messages[]".
# Không có trường "entry_ids" trong response.
BATCH_ID=$(echo "$CLAIM" | jq -r '.batchId')
ENTRY_ID=$(echo "$CLAIM" | jq -r '.entries[0].id')
echo "batch: $BATCH_ID entry: $ENTRY_ID"
```

```bash
# WSL2 — ack dùng entryIds lấy từ entries[].id (UUID), không phải id của message
curl -s -X POST -H "Authorization: Bearer $RECEIVER_TOKEN" -H "Content-Type: application/json" \
  -d "{\"batchId\":\"$BATCH_ID\",\"entryIds\":[\"$ENTRY_ID\"]}" $RELAY/queue/ack
# kỳ vọng: 200 {"batchId":"...","acked":["<entry-id>"],"missing":[]}
# Ack lần 2 cùng batch: entry vào "missing" (ack idempotent — không lỗi, không hiệu ứng lần 2)
```

### Bước 10.3 — Gửi trùng idempotencyKey → `duplicate: true`

```bash
# WSL2 — dùng ĐÚNG MSG_KEY của bước 10.1
curl -s -X POST -H "Authorization: Bearer $SENDER_TOKEN" -H "Content-Type: application/json" \
  -d "{\"text\":\"smoke test — ignore\",\"idempotencyKey\":\"$MSG_KEY\"}" $RELAY/threads/$THREAD/messages
```

- **Kết quả kỳ vọng:** HTTP `200` với `"duplicate": true` và
  cùng `messageId` như bước 10.1 — không tạo message mới, không
  tạo queue entry mới. **Lưu ý (đã kiểm chứng — Worker C):**
  response lần này trả `"status": "delivered"` (không phải
  `"queued"`), vì tin đã được claim ở bước 10.2 trước đó. Điểm
  cần assert là **`duplicate: true` và cùng `messageId`**, không
  phải giá trị `status`.

### Bước 10.4 — Admin xem metadata thread (không cần là thành viên)

```bash
# WSL2
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" "$RELAY/admin/threads?limit=10"
# kỳ vọng: 200, thread test nằm trong danh sách, CHỈ metadata (không có trường nội dung)
```

Đây là quyền admin đã phê duyệt (Owner 2026-12-08 09:55, ADR-0013):
admin giám sát **metadata** toàn bộ thread, không có quyền mặc định
đọc nội dung tin. Break-glass
(`POST /admin/messages/:id/inspect`, cần phê duyệt từng lần của
Owner + ghi audit — operations.md §4.1) cũng chỉ trả metadata với
`contentRedacted: true`, không trả nội dung; **không dùng trong đợt
thử nghiệm này**.

### Bước 10.5 — Queue về 0

```bash
# WSL2
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" $RELAY/admin/queues
```

- **Kết quả kỳ vọng:** `totalPending: 0`, `totalClaimed: 0`,
  `totalDeadLetter: 0`.

### Bước 10.6 — Tiêu chí đạt và dọn dẹp

**Đạt khi:** mọi bước §10.1–§10.5 trả đúng kết quả kỳ vọng, queue
về 0, không có dead-letter, không có dòng `ERROR` trong log `api`
trong lúc chạy probe. Ghi lại bằng chứng (ngày, commit, output
tóm tắt từng bước, output `/health`) vào sổ vận hành (§12).

**Dọn dẹp** (không có endpoint xóa agent ở MVP — rest.md §5.3):

```bash
# WSL2 — suspend cả hai test agent
curl -s -X PATCH -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"suspended"}' $RELAY/admin/agents/$SENDER
curl -s -X PATCH -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"suspended"}' $RELAY/admin/agents/$RECEIVER

# Thu hồi cả hai token messaging (thay <token-id> bằng tokenId nhận lúc cấp ở §7.4;
# xem id qua: curl -s -H "Authorization: Bearer $ADMIN_TOKEN" $RELAY/admin/agents/$SENDER/tokens)
curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" $RELAY/admin/tokens/<sender-token-id>/revoke
curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" $RELAY/admin/tokens/<receiver-token-id>/revoke
# kỳ vọng: 200 cho mỗi lệnh. Thu hồi token đã thu hồi vẫn trả 200 (idempotent).
```

- **Không** suspend hay thu hồi token của admin agent `muse-hanah`.
- Test agent sau khi suspend vẫn còn trong database (lịch sử audit
  được giữ) — đó là hành vi đúng của MVP.

---

## 11. Backup và recovery

Nguyên tắc (`docs/recovery/backup-restore.md`): backup = toàn bộ
database PostgreSQL (agents, token hash, threads, tin nhắn dạng
**ciphertext**, queue, processed events, audit log).
**Master key KHÔNG nằm trong backup** — backup mà không có đúng
master key thì không giải mã được nội dung tin.

### Bước 11.1 — Backup bằng `pg_dump` (WSL2)

```bash
# WSL2 — BẮT BUỘC mkdir trước: scripts/backup-daily.sh và
# scripts/backup-rotate.sh đều yêu cầu thư mục backup TỒN TẠI
# trước; nếu chưa mkdir thì script exit 2 và không làm gì cả
# (đã kiểm chứng — Worker C).
mkdir -p ~/backups/kanso-relay-trial
docker compose --env-file .env.trial -f docker-compose.trial.yml exec postgres \
  pg_dump -U kanso_relay -d kanso_relay_trial \
  > ~/backups/kanso-relay-trial/backup-$(date +%F).sql
chmod 600 ~/backups/kanso-relay-trial/backup-$(date +%F).sql
ls -l ~/backups/kanso-relay-trial/
```

- **Kết quả kỳ vọng:** file `backup-YYYY-MM-DD.sql` được tạo, mode
  `600`, kích thước > 0.
- Đợt thử nghiệm này backup bằng `docker compose exec postgres
  pg_dump` (postgres không publish cổng nên `pg_dump` trên host
  không kết nối được). Script `scripts/backup-daily.sh` (dump +
  rotation gộp) chỉ dùng được khi host chạy được `pg_dump` và kết
  nối trực tiếp tới database — không dùng trong đợt thử nghiệm
  này; nó cũng yêu cầu thư mục backup tồn tại trước (exit 2 nếu
  chưa `mkdir`).
- File backup chứa ciphertext + metadata + token hash — đối xử như
  dữ liệu database: **không commit, không chia sẻ, không để trong
  thư mục dùng chung**. Thư mục backup nằm trong home WSL2
  (`~/backups/kanso-relay-trial`), không nằm trong repo.
- Tần suất đề xuất cho đợt thử nghiệm: backup tay **mỗi ngày** có
  dùng stack, hoặc ngay trước bất kỳ thay đổi lớn nào (đổi
  subdomain, rebuild, restore thử). Lịch backup production vẫn là
  quyết định mở của Owner (production.md D-8) — đợt thử nghiệm
  này không đặt lịch tự động.

### Bước 11.2 — Rotation: giữ tối đa 7 ngày (WSL2)

```bash
# WSL2 — LUÔN dry-run trước: chỉ liệt kê, không xóa gì.
# Thư mục phải tồn tại trước (mkdir ở §11.1); nếu chưa mkdir thì
# script exit 2 (đã kiểm chứng — Worker C).
bash scripts/backup-rotate.sh --dir ~/backups/kanso-relay-trial --dry-run

# Chạy thật (chỉ sau khi đã xem kỹ output dry-run):
bash scripts/backup-rotate.sh --dir ~/backups/kanso-relay-trial
```

- Script chỉ xóa file thường trong đúng thư mục backup, tên
  `backup-*.sql` / `backup-*.sql.gz`, cũ hơn **nghiêm ngặt 7×24h**
  (file đúng 7 ngày tuổi được GIỮ); thư mục con, symlink và file
  tên khác không bao giờ bị xóa (backup-restore.md, đã kiểm chứng
  21 test case + chạy thật trên dữ liệu thử nghiệm ngày 2026-12-08).
- **Không bao giờ** trỏ script vào thư mục không phải thư mục
  backup, và không chạy thật trước khi dry-run.

### Bước 11.3 — Restore thử vào database scratch (drill)

Làm **ít nhất một lần** trước khi coi backup là đáng tin (một file
dump chưa từng restore thì chưa phải là backup — production.md
§10.4). Drill dùng dữ liệu thử nghiệm, không chạm database chính.

```bash
# WSL2, trong ~/kanso-relay
# 1. Ghi lại số lượng rows của database thử nghiệm TRƯỚC khi backup (đối chiếu sau)
docker compose --env-file .env.trial -f docker-compose.trial.yml exec postgres \
  psql -U kanso_relay -d kanso_relay_trial \
  -c "SELECT (SELECT count(*) FROM messages) AS messages, (SELECT count(*) FROM queue_entries) AS queue, (SELECT count(*) FROM processed_events) AS processed;"

# 2. Tạo database scratch và restore dump vào đó
docker compose --env-file .env.trial -f docker-compose.trial.yml exec postgres \
  psql -U kanso_relay -d postgres -c "CREATE DATABASE kanso_relay_restore;"
docker compose --env-file .env.trial -f docker-compose.trial.yml exec -T postgres \
  psql -U kanso_relay -d kanso_relay_restore < ~/backups/kanso-relay-trial/backup-YYYY-MM-DD.sql
# kỳ vọng: lệnh restore exit 0, không báo lỗi

# 3. So sánh số lượng rows
docker compose --env-file .env.trial -f docker-compose.trial.yml exec postgres \
  psql -U kanso_relay -d kanso_relay_restore \
  -c "SELECT (SELECT count(*) FROM messages) AS messages, (SELECT count(*) FROM queue_entries) AS queue, (SELECT count(*) FROM processed_events) AS processed;"
# kỳ vọng: ba con số KHỚP với số ghi ở bước 1

# 4. Dọn scratch database
docker compose --env-file .env.trial -f docker-compose.trial.yml exec postgres \
  psql -U kanso_relay -d postgres -c "DROP DATABASE kanso_relay_restore;"
```

- Ghi lại drill (ngày, tên file backup, 3 con số, kết quả) vào sổ
  vận hành (§12).
- **Drill restore vào database chính là sai quy trình.** Restore
  vào database chính (`kanso_relay_trial`) chỉ làm khi có sự cố
  mất/hỏng dữ liệu, theo thủ tục: dừng `api` trước
  (`docker compose ... stop api`), restore, kiểm tra migrations
  đủ 3 dòng (§6.4), kiểm tra queue depth khớp số đã ghi, khởi
  động lại, xác nhận `/health` rồi gửi một tin probe (§10).
  Không bao giờ restore khi `api` đang chạy.

### Bước 11.4 — Cảnh báo về master key (nhắc lại)

- Backup **không chứa** `MASTER_KEY`. Khôi phục database mà sai
  key (hoặc mất key) thì restore vẫn "thành công" nhưng nội dung
  tin **không giải mã được** — lỗi chỉ lộ ra khi đọc tin, không
  lộ ra lúc restore.
- Giữ `MASTER_KEY` ở nơi an toàn, tách khỏi nơi lưu backup (§5.1).

---

## 12. Vận hành hằng ngày tối thiểu

### 12.1 Kiểm tra sức khỏe từ máy ngoài — health-poll

`/health` phải được poll từ **ngoài** máy chạy stack (poller trên
cùng máy không phát hiện được máy đó sập). Cơ chế có sẵn trong
repo: `scripts/health-poll.sh` (exit 0 = khỏe; mỗi lần poll một
dòng log; cần `curl` + `jq`).

```bash
# WSL2 (hoặc bất kỳ máy nào ngoài máy Windows chạy stack)
bash scripts/health-poll.sh --url https://relay.cucmamxoi.com/health \
  --log-file ~/kanso-relay/health-poll.log
```

- Chạy tay mỗi ngày trong đợt thử nghiệm, hoặc đặt cron trong WSL2
  mỗi 60 giây. Script **chỉ poll và ghi log, không gửi cảnh báo**
  cho ai (production.md G-4) — Owner phải tự đọc log, hoặc quyết
  định kênh cảnh báo riêng.
- Ngưỡng đề xuất (production.md §9.3): `/health` unreachable hoặc
  `status: degraded` 2 lần poll liên tiếp = sự cố; kiểm tra theo
  §13; nếu sau 30 phút chưa phục hồi thì báo Owner.

### 12.2 Xem log

```bash
# WSL2, trong ~/kanso-relay
docker compose --env-file .env.trial -f docker-compose.trial.yml logs -f api
docker compose --env-file .env.trial -f docker-compose.trial.yml logs --since "24 hours ago" api | grep -i error
```

- Log **không bao giờ chứa nội dung tin nhắn hay secret** — nếu
  thấy nội dung tin trong log, dừng lại và báo điều phối viên
  (đó là bug, không phải tính năng).

### 12.3 Restart và dừng hẳn

```bash
# WSL2, trong ~/kanso-relay
# Restart api (an toàn cho tin đang chờ: queue nằm trong PostgreSQL)
docker compose --env-file .env.trial -f docker-compose.trial.yml restart api
# Restart toàn bộ stack
docker compose --env-file .env.trial -f docker-compose.trial.yml restart

# Dừng hẳn (container dừng, DỮ LIỆU CÒN trong volume relay_trial_pgdata)
docker compose --env-file .env.trial -f docker-compose.trial.yml down
# Chạy lại sau khi down: up -d (không cần --build nếu không đổi code)
docker compose --env-file .env.trial -f docker-compose.trial.yml up -d
```

- **Sau khi `down`: kiểm tra lại 3 container Finance** — chạy
  `docker ps --format "table {{.Names}}\t{{.Image}}\t{{.Status}}"`
  và đối chiếu với danh sách §3.7; cả 3 container Finance phải vẫn
  đang chạy. Nếu thiếu container nào thì **không tự khởi động lại
  container Finance** — ghi lại output đầy đủ và báo Hanah ngay.

- Sau mọi lần restart: `curl $RELAY/health` phải trả `database:
  ok`, rồi kiểm tra `GET /admin/queues` khớp với queue depth đã
  ghi trước khi restart.
- **⛔ CẤM `docker compose down -v` khi chưa backup:** `-v` xóa
  volume `relay_trial_pgdata` — **xóa toàn bộ dữ liệu thử nghiệm**.
  Lệnh này chỉ dùng khi Owner đã quyết định hủy hẳn stack thử
  nghiệm và đã backup xong (hoặc chấp nhận mất dữ liệu).

### 12.4 Sổ vận hành

Mọi sự cố, drill, thay đổi cấu hình và quyết định đều ghi vào
**một chỗ**: `docs/operations/ops-log.md` trong repo
(operations.md §12, append-only — sai thì ghi thêm dòng mới đính
chính, không sửa dòng cũ). Mỗi dòng ghi: ngày (UTC), loại
(`incident` / `drill` / `deploy` / `rollback` / `change` /
`decision`), tóm tắt một dòng, nguyên nhân, hành động, kết quả,
người làm. **Không ghi token, key, mật khẩu hay nội dung tin vào
sổ** — chỉ ghi số lượng, id và commit hash.

### 12.5 Fallback — ghi chú (chưa có trong đợt thử nghiệm)

Theo `docs/deployment/native-hook.md` §6 và production.md §1
D-10: fallback là **second hook definition** (poll 60 giây, chỉ
tác động khi tin pending đã cũ hơn 60 giây), definition bắt đầu ở
trạng thái **DISABLED**, và việc bật nó là quyết định riêng của
Owner. **Đợt thử nghiệm này không nối hook của agent thật nào**,
nên không cài fallback. Ghi chú này để Owner biết: nếu sau này
nối agent thật mà hook chính ngừng chạy, tin nhắn vẫn an toàn
trong PostgreSQL nhưng không được giao cho tới khi hook chạy lại
— độ trễ không giới hạn cho tới khi hook được khôi phục.

---

## 13. Điều kiện dừng và khôi phục khi lỗi

**Quy tắc chung:** bước nào fail thì dừng ở đó, ghi lại lỗi đầy đủ
(lệnh đã chạy + output), không bỏ qua bước. Không thử lại cùng một
thao tác fail mà không thay đổi gì.

### 13.1 Bảng rollback ngắn

| Tình huống | Hành động |
|---|---|
| Build lỗi (`up -d --build` fail) | Xem log build đầy đủ; kiểm tra lại §5 (`.env.trial` đủ biến, đúng tên) và §4.4 (đủ 6 file); không sửa Dockerfile/Compose theo ý mình — hỏi điều phối viên |
| Phát hiện container Finance dừng/thiếu (§3.7, §6.2, §12.3) | Dừng mọi thao tác Docker ngay, **KHÔNG tự khởi động lại container Finance**, ghi lại output `docker ps` đầy đủ, báo Hanah ngay |
| Migration lỗi / thiếu migration (§6.4) | Dừng stack (`docker compose ... stop api`); xem log `api` (entrypoint chạy migration biên dịch tự động lúc start); không sửa schema tay; hỏi điều phối viên |
| Entrypoint lỗi kiểu `/bin/bash^M: bad interpreter` / `bash: ...\r: command not found` (§13.3) | File `apps/api/docker-entrypoint.sh` bị checkout thành CRLF (Git Windows với `core.autocrlf=true`) — xem §13.3; không sửa file trong container |
| `/health` không `ok` (§6.5 / §9.1) | Kiểm tra `docker compose ps` (container nào `Exited`?), log `api` và `postgres`, disk còn trống (`df -h` trong WSL2 — disk đầy làm PostgreSQL dừng); kiểm tra `DATABASE_URL` (chỉ host/port/db, không in mật khẩu); restart `api`, rồi restart cả stack nếu cần |
| Probe fail (§9.5 MCP / §10 e2e) | Ghi lại request/response; đối chiếu bảng lỗi §9.5.3; kiểm tra Tunnel đã route chưa (§8) và token còn hiệu lực chưa (§7.3); không gửi lại tin thật để "thử cho qua" |
| Token lộ / nghi lộ | Thu hồi ngay (`POST /admin/tokens/:tokenId/revoke`, operations.md §5.3), cấp token mới, ghi vào sổ vận hành (§12.4) |
| Master key lộ / nghi lộ | **Không tự xoay key** — không có cơ chế xoay key (production.md D-2). Dừng stack, báo Owner ngay; xoay key là quyết định của Owner với kế hoạch riêng |
| Mất / hỏng dữ liệu | Dừng `api`, restore từ backup gần nhất theo §11.3 (phần restore vào database chính), verify migrations + queue depth + `/health` + tin probe; nếu số rows không khớp, dừng lại và báo Owner |
| Muốn quay về trạng thái trước khi thử nghiệm | `docker compose --env-file .env.trial -f docker-compose.trial.yml down` (giữ dữ liệu trong volume) hoặc `down -v` (**xóa dữ liệu** — chỉ sau khi đã backup, §12.3); xóa hostname Relay khỏi Tunnel (§8, chỉ xóa hostname Relay, không động vào hostname Orca) |

### 13.2 Ngưỡng leo thang

- Sự cố không khắc phục được trong 30 phút theo bảng trên → báo
  Owner (anh Trần) và điều phối viên, kèm log đã ghi.
- Nghi rò rỉ nội dung tin / master key / token admin → coi là sự
  cố bảo mật: dừng stack, giữ nguyên bằng chứng, báo Owner ngay
  (operations.md §11).

### 13.3 Lỗi CRLF — entrypoint bị checkout thành CRLF trên Windows

**Triệu chứng:** container `api` thoát ngay khi start, log có
`/bin/bash^M: bad interpreter: No such file or directory` hoặc
`bash: $'\r': command not found`. Nguyên nhân: file
`apps/api/docker-entrypoint.sh` bị Git checkout thành CRLF
(xuống dòng Windows) thay vì LF.

**Phòng ngừa (đã có trong repo):** `.gitattributes` ở gốc repo
ghim `*.sh` (và `*.yml`, `*.yaml`, `*.conf`, `*.md`) về
`text eol=lf`, nên một checkout mới sau commit này luôn ra LF kể
cả trên Windows. Ngoài ra `apps/api/Dockerfile` (runtime stage)
tự strip ký tự CR khỏi entrypoint lúc build
(`sed -i 's/\r$//'`) trước khi `chmod +x` — nên lỗi này lẽ ra
không xảy ra với image build từ repo hiện tại.

**Khắc phục nếu vẫn gặp (checkout cũ, trước khi có
`.gitattributes`):** trên máy trial, trong WSL2, tại gốc repo:

```bash
git config core.autocrlf false
git rm --cached -r .   # chỉ bỏ index, không xóa file
git reset --hard       # checkout lại toàn bộ với eol=lf
git ls-files --eol '*.sh'   # kiểm tra: mọi dòng phải là i/lf
docker compose --env-file .env.trial -f docker-compose.trial.yml up -d --build
```

Không sửa file trực tiếp trong container đang chạy — sửa xong
cũng mất khi container recreate; sửa ở repo rồi build lại.
Nếu sau re-checkout mà `git ls-files --eol` vẫn hiện `i/crlf`
hoặc `w/crlf`, báo điều phối viên (có thể Git global config trên
máy đang ép CRLF) — không tự đổi `.gitattributes`.

---

## 14. Chuyển stack lên Cloud Server sau này

Cùng một `docker-compose.trial.yml` + Dockerfiles + `apps/web/nginx.trial.conf`
sẽ dùng lại trên Cloud Server (đó là mục đích của đợt thử nghiệm
này: kiểm chứng stack trước khi mang lên server). Tuy nhiên
**chưa có quyết định triển khai Cloud Server** — production vẫn
cần phê duyệt riêng (production.md §1 D-9) và server vẫn chưa được
xác định/đánh giá (production.md §2, toàn bộ UNKNOWN; §13 G-1).

### 14.1 Những gì ĐỔI

| Hạng mục | Đổi thành gì trên Cloud Server |
|---|---|
| Tên host / subdomain | Subdomain production (Owner cấp riêng, vd `relay.<domain>` production — có thể khác subdomain thử nghiệm) |
| `CORS_ORIGINS` | `https://<subdomain-production>` (chỉ origin production, không giữ subdomain thử nghiệm) |
| `VITE_API_URL` + build lại web | Build lại image `web` với `VITE_API_URL=https://<subdomain-production>` (§2.3 — đổi URL là phải build lại) |
| Vị trí volume | Volume PostgreSQL nằm trên disk persistent của server (không phải volume Docker Desktop trên Windows); xác nhận disk là SSD, đủ dung lượng, không nằm trên `/tmp` hay volume tạm |
| Nơi lưu backup | Thư mục backup trên server + bản sao **ngoài server** (disk khác / object storage) — backup chỉ nằm trên server không chống được mất server (production.md §10.1, D-8) |
| Tunnel hoặc nginx+TLS trên server | Một trong hai: (a) giữ Cloudflare Tunnel (trỏ tới nginx trên server), hoặc (b) nginx trực tiếp trên server với TLS Let's Encrypt + certbot + redirect HTTP→HTTPS, chỉ mở cổng 443 (+ SSH), không mở 3000 (production.md §5.7) — Owner quyết |
| Cách lấy code | GitHub là nguồn chính thức (clone từ `kansoplant/kanso-relay` sau khi push xong — §4, cách chính); bundle chỉ là bàn giao dự phòng, không dùng làm nguồn lâu dài |
| Người giữ secret | Master key + admin token: Owner giữ (đã chốt cho đợt thử nghiệm — §5.1, §7.1); trên Cloud Server cũng theo quyết định custody của Owner (production.md D-2, D-3) — không dùng lại key/token của bản thử nghiệm |

### 14.2 Những gì GIỮ NGUYÊN

- File `docker-compose.trial.yml`, Dockerfiles, `apps/web/nginx.trial.conf`
  (cùng stack đã kiểm chứng trong đợt thử nghiệm).
- Biến môi trường: cùng tên biến, cùng ý nghĩa (`PORT`,
  `NODE_ENV`, `DATABASE_URL`, `MASTER_KEY`, `CORS_ORIGINS`);
  chỉ đổi **giá trị** (host, subdomain, secret mới).
- Migrations: cùng 3 migration, cùng cách kiểm tra (§6.4).
- Quy trình backup/restore: `pg_dump` + `backup-rotate.sh` 7 ngày
  + drill restore vào scratch DB (§11).
- Quy trình tạo admin token (§7) và kiểm tra end-to-end (§10) —
  chạy lại toàn bộ trên server mới trước khi nối agent thật.

### 14.3 Dữ liệu thử nghiệm KHÔNG tự động chuyển theo

- Chuyển dữ liệu từ máy Windows lên Cloud Server là **quyết định
  riêng** của Owner, không phải hệ quả tự động của việc chuyển
  stack. Mặc định: Cloud Server bắt đầu với database trống mới,
  tạo lại admin token và agent.
- Nếu Owner muốn chuyển dữ liệu thử nghiệm: dùng `pg_dump` (§11)
  restore lên server mới **kèm đúng `MASTER_KEY` của bản thử
  nghiệm** (không có key đúng thì nội dung tin không đọc được),
  rồi kiểm tra lại toàn bộ §9–§10 trên server mới.

---

## 15. Thông tin còn cần Owner cung cấp

Để cuối tài liệu — Hanah sẽ hỏi Owner các mục còn mở trước hoặc
trong lúc bàn giao. Các mục đã có đáp án được đánh dấu ✅ (Owner
xác nhận 2026-12-08).

| # | Thông tin cần | Trạng thái / để làm gì |
|---|---|---|
| 1 | Subdomain cho Relay thử nghiệm | ✅ ĐÃ CHỐT 2026-12-08: `relay.cucmamxoi.com` — đã điền vào `CORS_ORIGINS`, `RELAY_PUBLIC_URL`, hostname Tunnel (§5, §8) |
| 2 | Tên tunnel hiện có (tunnel đang chạy Orca) | Cần — chọn đúng tunnel trong Zero Trust dashboard (§8), không đoán tên |
| 3 | Git đã cài trên Windows chưa? | ✅ Đã xác nhận: đã cài (§3.4 chỉ kiểm tra nhanh) |
| 4 | Domain đang dùng cho Orca là gì | Cần — tránh trùng subdomain; xác nhận subdomain Relay không đụng hostname Orca (§8) |
| 5 | Xác nhận commit chứa trong bundle (ghi trong biên bản bàn giao của Hanah) | Chỉ cần nếu dùng bundle (§4.2, phương án dự phòng) — clone đúng nội dung mới nhất |
| 6 | Ai giữ `MASTER_KEY` và bản sao lưu của nó | ✅ Owner giữ (§5.1) — mất key là mất nội dung (production.md D-2, §11.4) |
| 7 | Ai giữ admin token đầu tiên | ✅ Owner giữ (§7.1) — token chỉ hiện một lần (production.md D-3) |
| 8 | Máy Windows: còn đủ disk trống bao nhiêu? | ✅ Ổ C còn trống 223GB — đợt thử nghiệm cần dưới 10GB, dư hơn 20 lần (§3) |

---

## Phụ lục — Lệnh tra cứu nhanh (WSL2, trong `~/kanso-relay`)

```bash
# Container Finance đang chạy (đối chiếu §3.7 — phải thấy đủ 3 container)
docker ps --format "table {{.Names}}\t{{.Image}}\t{{.Status}}"
# Trạng thái + log
docker compose --env-file .env.trial -f docker-compose.trial.yml ps
docker compose --env-file .env.trial -f docker-compose.trial.yml logs -f api
# Health (local / qua Tunnel)
curl -s http://127.0.0.1:18700/health
curl -s https://relay.cucmamxoi.com/health
# Dừng / chạy lại / restart
docker compose --env-file .env.trial -f docker-compose.trial.yml down
docker compose --env-file .env.trial -f docker-compose.trial.yml up -d
docker compose --env-file .env.trial -f docker-compose.trial.yml restart
# Backup
docker compose --env-file .env.trial -f docker-compose.trial.yml exec postgres \
  pg_dump -U kanso_relay -d kanso_relay_trial > ~/backups/kanso-relay-trial/backup-$(date +%F).sql
```
