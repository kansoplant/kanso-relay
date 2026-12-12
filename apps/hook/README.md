# apps/hook — Native Hook (wake-on-event, real relay transport)

> Install from scratch: `docs/deployment/native-hook.md` (wrapper +
> definition + dry-run + enable). This README describes the
> mechanism; the deployment doc is the procedure.

## Nguồn (PoC đã kiểm chứng, 2026-12-07)

Hook này tái dùng hai PoC đã đo được, ở mức thuật toán/ngữ nghĩa:

1. **PoC Native Hook** — `~/hooks/scripts/poc-realtime-wake-test.sh`,
   ghi chép đầy đủ tại
   `~/workspace/operations/agent-state/poc-realtime/README.md`.
   Đã kiểm chứng: poll Bash mỗi 10 giây, 21 lần poll khi idle đều silent
   ("poc queue empty", 25–49 ms/lần, **0 lần khởi động AI worker**);
   3/3 sự kiện giả lập đều wake đúng 1 lần; gửi lại cùng `event_id` thì
   bị chặn silent ("poc duplicate event suppressed"); độ trễ sự kiện →
   worker bắt đầu 9,7–44,6 giây. Phục hồi sau restart **chưa kiểm chứng**.
2. **PoC Gateway batch hook** — `~/hooks/scripts/poc-gateway-batch.sh`
   (`~/workspace/operations/agent-state/poc-gateway/`).
   Đã kiểm chứng: claim **toàn bộ** pending thành **1 batch**, wake đúng
   1 lần/batch (burst 5 sự kiện → 1 wake; 12 sự kiện duy nhất, 0 mất,
   0 trùng).

## Cơ chế (hook.sh, M3)

Hook nói chuyện với relay thật qua REST (`GET /queue`,
`POST /queue/claim`, xem `docs/api/rest.md` §5.7), dùng Bash + curl +
jq, không gọi model AI:

```
hook.sh --once (mỗi 10 giây với hook chính, 60 giây với hook fallback,
  do Hatch runtime gọi)
  -> thử giữ flock trên state/worker.lock (xem "Serialisation")
     nếu lock đang bị giữ: silent, exit 0, KHÔNG poll, KHÔNG claim
  -> GET /queue?status=pending&limit=100
     queue trống: silent, KHÔNG đánh thức AI worker (0 token khi idle)
     relay không tới được / lỗi HTTP: log observation, exit 0, không wake
  -> chế độ fallback (HOOK_FALLBACK_MODE=1, ADR-0016): chỉ làm tiếp
     khi entry pending lâu nhất đã cũ hơn HOOK_STALE_AFTER_SECONDS
     (mặc định 60 giây); còn mới thì silent — hook chính sở hữu queue
  -> lọc message_id đã wake trong cửa sổ dedup (state/seen.txt)
     toàn bộ đều trùng: silent, không claim
  -> POST /queue/claim {} — claim toàn bộ pending thành 1 batch
     (tối đa 100, lease 300 giây)
  -> ghi message_id sẽ wake vào state/seen.txt (kèm epoch giây)
     — ghi TRƯỚC lúc wake (ADR-0014): trên đường harness thật,
     wake() thoát tiến trình ngay nên ghi sau sẽ không bao giờ chạy
  -> wake ĐÚNG 1 lần với payload chỉ chứa ID (không có nội dung tin):
     { batch_id, entry_ids[], message_ids[], count,
       detected_at_epoch_ms, lease_seconds, source }
     Worker đọc nội dung tin sau khi wake qua MCP inbox.
```

Thư mục làm việc (mặc định = thư mục chứa `hook.sh`, đổi được bằng
`HOOK_BASE_DIR` — **một thư mục riêng cho mỗi agent**):

| Thư mục / file | Vai trò |
|---|---|
| `state/seen.txt` | `<epoch_seconds> <message_id>` đã wake (chống trùng trong cửa sổ dedup, mặc định 240 giây < lease 300 giây; xem ADR-0011) |
| `state/worker.lock` | flock giữ suốt chu kỳ đang chạy worker (serialisation) |
| `state/worker.info` | `<pid> <epoch> <batch_id\|->` của chu kỳ đang giữ lock (quan sát) |
| `results/wakes.jsonl` | 1 dòng JSON / lần wake (chỉ ở chế độ test mặc định) |

`HATCH_HOOK_DRY_RUN=1`: chỉ báo cáo số pending, không claim, không wake.

## Lease renewal heartbeat (`renew.sh`, M3 — ADR-0012)

Worker xử lý batch dài hơn lease 300 giây thì mất batch giữa chừng.
`renew.sh` giữ lease sống bằng cách gọi `POST /queue/renew` mỗi
150 giây (nửa lease) trong lúc worker còn chạy. **Worker** là bên
khởi động heartbeat ngay khi bắt đầu xử lý — hook không làm được việc
này: trên đường harness thật, tiến trình hook thoát ngay khi `wake`
in kết quả (ADR-0014) và không biết PID của worker. Lease 300 giây
tính từ lúc **claim**, nên worker thức dậy muộn có thể chỉ còn rất ít
lease; lần renew đầu tiên của `renew.sh` chạy ngay lập tức và kéo dài
lease còn sống thành 300 giây tính từ lúc worker bắt đầu. Lease đã
hết hạn trước khi worker bắt đầu thì không renew được nữa (422):
batch được requeue/re-deliver và ack muộn rơi vào `missing` (ack gắn
batch + lease còn sống). `renew.sh` nhận cả env của hook
(`KANSO_RELAY_URL`, `KANSO_RELAY_TOKEN`, `KANSO_RELAY_TOKEN_FILE`)
lẫn tên cũ (`RELAY_API_URL`, `RELAY_TOKEN`):

```bash
apps/hook/renew.sh --batch-id "$BATCH_ID" --pid "$WORKER_PID" &
RENEW_PID=$!
# ... worker xử lý batch ...
kill "$RENEW_PID" 2>/dev/null || true
```

- Dừng khi worker thoát (`--pid`) hoặc khi một lần renew lỗi
  (non-200) — fail-safe: lease hết hạn, batch được requeue, không
  bị worker đã chết giữ.
- Mỗi entry chỉ renew tối đa 10 lần trong một lần claim
  (`MAX_LEASE_RENEWALS`); sau đó renew trả 422 và batch phải được
  re-claim hoặc requeue.
- Kiểm thử: `bash apps/hook/renew.test.sh` (stub relay bằng python3,
  không cần relay thật).

## Sender-side outbox (`outbox.sh`, M3 — FR-M10, tiêu chí A13)

Khi relay không tới được, phía gửi spool tin vào file local thay vì
mất tin:

```bash
# Gửi: relay sống -> gửi thẳng; relay chết -> spool, exit 0
RELAY_TOKEN=kr_... apps/hook/outbox.sh send --thread-id <uuid> --text "..."
# Xả spool khi relay sống lại (đúng thứ tự, đúng 1 lần nhờ idempotency key)
RELAY_TOKEN=kr_... apps/hook/outbox.sh drain
# Xem còn bao nhiêu tin chưa xả
apps/hook/outbox.sh status
```

- File spool mặc định `apps/hook/outbox/outbox.jsonl` (JSONL, một
  entry gồm `threadId` + `text` + `idempotencyKey`, đổi được bằng
  `OUTBOX_FILE`). Gửi lại key đã thấy -> relay trả `duplicate: true`,
  drain coi như đã gửi — không tạo trùng.
- Retry với backoff nhân đôi, bắt đầu 10 giây, tối đa 300 giây (như
  queue retry của M2, đổi được bằng `OUTBOX_BACKOFF_BASE_SECONDS` /
  `OUTBOX_BACKOFF_MAX_SECONDS`). Drain dừng ở entry đầu tiên vẫn lỗi
  sau `OUTBOX_DRAIN_MAX_ATTEMPTS` lần (mặc định 0 = retry tới khi
  được) để giữ đúng thứ tự.
- Lỗi 4xx (trừ 429) không spool: request sai thì retry cũng không
  được — `send` trả exit 1, `drain` bỏ entry đó và tiếp tục.
- An toàn khi crash: `drain` chuyển spool sang file `.processing`
  trước khi gửi; bị kill giữa chừng thì lần drain sau khôi phục
  `.processing` trước (cũ nhất trước). Gửi trùng do crash sau khi
  gửi nhưng trước khi xóa entry vẫn an toàn nhờ idempotency key.
- Transport: REST (`POST /threads/:id/messages`) — MCP chưa nối dây
  ở script này.
- Kiểm thử: `bash apps/hook/outbox.test.sh` (stub relay bằng python3,
  kiểm tra A13: relay chết -> gửi 3 tin -> relay sống lại -> cả 3
  được gửi đúng 1 lần, đúng thứ tự).

## Serialisation (FR-W4, ADR-0011)

Một chu kỳ giữ flock độc quyền trên `state/worker.lock` trong toàn bộ
chu kỳ. **Ngoại lệ quan trọng trên đường harness thật (ADR-0014,
kiểm chứng 2026-12-08):** với `WAKE_COMMAND=hatch` dưới harness thật,
hàm `wake()` của runtime in `HATCH_HOOK_RESULT` rồi **thoát tiến
trình hook ngay lập tức** — flock được giải phóng tại lúc wake, không
giữ suốt lúc worker chạy. Lock chỉ serialise các chu kỳ poll của
hook, không serialise các worker. (Với `WAKE_COMMAND` là file thực
thi đồng bộ, hoặc với runtime giả lập `sim-runtime.sh`, wake block
tới khi worker xong nên flock đúng là giữ suốt lúc wake — các phép
đo serialisation M3/M5 dùng cấu hình này, xem
`docs/benchmark/milestone-5-measurements.md`.) Vì vậy trên đường
harness thật, việc "không có 2 worker đồng thời cho cùng một agent"
(FR-W4) hiện dựa vào claim nguyên tử + lease 300 giây phía server
và dedup `seen.txt` (ghi trước lúc wake), **không** dựa vào flock —
một batch mới tới trong lúc worker 1 còn chạy có thể được claim và
wake worker 2. Harness có tự serialise các worker được sinh ra hay
không là mục kiểm chứng còn mở (ADR-0014). Một lần gọi hook khác —
hoặc hook fallback — thấy lock bị giữ thì thoát
ngay (exit 0) mà không poll hay claim; các entry vẫn ở trạng thái
`pending` trên server và được claim ở lần poll sau khi worker trước
xong. Không có hàng đợi pending local (hàng đợi local sẽ đua với lease 300 giây và có thể
mất tin khi hook restart). Nếu tiến trình hook chết giữa chừng, hệ
điều hành tự giải phóng flock — không bao giờ kẹt lock cũ.

Điều kiện: `WAKE_COMMAND` phải đồng bộ (chỉ trả về khi worker xong).
Một worker bị kẹt không bao giờ trả về sẽ làm tắc hàng đợi của agent
đó cho tới khi operator can thiệp — cố tình fail-safe (không mất tin,
không trùng worker); xem `state/worker.info` và `GET /admin/queues`
để phát hiện.

## WAKE_COMMAND — cấu hình cách đánh thức worker

| Giá trị | Hành vi |
|---|---|
| *(không set, mặc định)* | Chế độ test: ghi payload vào `results/wakes.jsonl`, không khởi động worker thật |
| `hatch` | Gọi hàm `wake` của Hatch runtime (cần `HATCH_HOOK_RUNTIME` được source và cung cấp `wake`); lỗi cấu hình nếu không có hàm `wake` |
| `<đường dẫn thực thi>` | Chạy `<path> '<payload-json>'`; phải đồng bộ (xem trên) và phải là file thực thi được, kiểm tra lúc khởi động |

Khi chạy dưới Hatch runtime thật, đăng ký hook với
`WAKE_COMMAND=hatch`. **Cơ chế wake thật (đã kiểm chứng
2026-12-08, ADR-0014):** wake không đi qua binary `hatch` (binary
daemon, chỉ `-h`/`-V`, không có subcommand wake — và cũng không cần
có). Wake đi qua **giao thức stdout của harness**: harness chạy
script hook đã đăng ký với `HATCH_HOOK_RUNTIME` trỏ tới
`~/hooks/runtime/hatch_hook_runtime.sh`; hàm `wake()` của file đó
in một dòng `HATCH_HOOK_RESULT:{"decision":"wake",...}` rồi thoát
ngay, harness đọc dòng đó và sinh worker. Kết luận M5 "không gọi
được wake thật trên máy này" là **sai** — nó dựa trên việc tìm
subcommand wake trong binary và tìm hàm `wake` trong repo, trong
khi file runtime đã tồn tại sẵn ở `~/hooks/runtime/` (chính file
PoC dùng). Điều M5 xác lập đúng — và vẫn còn đúng — là **chưa từng
chứng minh wake thật end-to-end** (chưa có hook definition nào
được đăng ký, nên chuỗi đầy đủ tin → hook → worker thật → đọc
MCP inbox → ack chưa từng chạy). Xem `docs/deployment/hook.md`
§4.2 và `docs/deployment/native-hook.md`. Lưu ý: `wake()` thoát
ngay nên flock chỉ giữ qua chu kỳ poll, không giữ suốt lúc worker
chạy (ADR-0014).

## Biến môi trường

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `KANSO_RELAY_URL` | `http://localhost:3000` | Base URL của relay |
| `KANSO_RELAY_TOKEN` | — (bắt buộc nếu không có file) | Bearer token riêng của agent; **không bao giờ được log** |
| `KANSO_RELAY_TOKEN_FILE` | — | File chỉ chứa token (ưu tiên hơn env); nên để quyền `600` |
| `HOOK_BASE_DIR` | thư mục chứa `hook.sh` | Thư mục state/results; một thư mục cho mỗi agent |
| `HOOK_POLL_INTERVAL_SECONDS` | `10` | Khoảng poll ở chế độ `--loop` |
| `HOOK_HTTP_TIMEOUT_SECONDS` | `5` | Timeout mỗi request curl |
| `HOOK_SEEN_TTL_SECONDS` | `240` | Cửa sổ dedup local (phải < lease 300 giây) |
| `HOOK_SEEN_MAX_LINES` | `10000` | Giới hạn dòng của `seen.txt` (cắt còn 5000 dòng mới nhất) |
| `WAKE_COMMAND` | *(trống = chế độ test)* | Xem bảng trên |
| `HATCH_HOOK_RUNTIME` | — | Đường dẫn runtime hook của Hatch (tùy chọn; source để lấy hàm `log`/`silent`/`wake`) |
| `HATCH_HOOK_DRY_RUN` | `0` | `1` = chỉ báo cáo, không claim/wake |

Exit code: `0` = xong một chu kỳ (kể cả silent, worker bận, relay
không tới được, lỗi HTTP — không có trường hợp nào trong số đó là
hook crash); `2` = lỗi cấu hình (thiếu token, `WAKE_COMMAND` không
thực thi được, thiếu curl/jq, đối số sai).

## Fallback polling (FR-W6, ADR-0016 — đã có fallback)

Fallback là một hook definition thứ hai (`kanso-relay-fallback-hook`,
poll mỗi **60 giây**) chạy cùng `hook.sh` ở chế độ fallback
(`HOOK_FALLBACK_MODE=1`, wrapper
`apps/hook/kanso-relay-fallback-hook.sh`, definition template
`apps/hook/kanso-relay-fallback-hook.json`, bắt đầu DISABLED —
cài đặt theo `docs/deployment/native-hook.md` §6). Nó KHÔNG phải
cron Muse: cron 60 giây sẽ tốn một agent turn mỗi lượt chạy
(1.440 turn/ngày) dù inbox trống, vi phạm ưu tiên số 1 của Owner
— xem ADR-0016 §1 (đề xuất cron-worker bị bác bỏ).

Cơ chế: ở chế độ fallback, hook chỉ xử lý tin **cũ** — sau
`GET /queue` nó so tuổi của entry pending lâu nhất (`createdAt`)
với `HOOK_STALE_AFTER_SECONDS` (mặc định 60). Khi hook chính còn
khỏe, nó claim mọi batch trong ~10 giây nên fallback chỉ thấy tin
mới và giữ im lặng: không claim, không wake, tốn 0 quota. Khi hook
chính đã lỡ ≥ 6 lượt poll (tin pending lâu nhất ≥ 60 giây),
fallback claim toàn bộ batch và wake như hook chính; payload mang
`"source": "fallback"` (hook chính mang `"source": "hook"`), nên
một lần wake fallback trong log chính là tín hiệu hook chính đang
chết. `createdAt` thiếu/không parse được thì coi là cũ (fail-safe
về phía giao tin). Thử lại sau khi hết lease bị giới hạn bởi
dead-letter 5 lần của server; tin giao lại trong cửa sổ seen
240 giây bị chặn. Kiểm chứng end-to-end trong
`apps/hook/fallback.test.sh` (52 checks). Fallback BẮT BUỘC dùng
chung `HOOK_BASE_DIR` (cùng lock, cùng seen file) và token file
với hook chính — không bao giờ trỏ sang state dir riêng.

Fallback bao phủ: definition hook chính bị disable/xóa, wrapper
chính hỏng, tiến trình hook chính kẹt/crash. KHÔNG bao phủ:
harness sập (không definition nào chạy), bản thân `hook.sh` hỏng
(dùng chung script, có chủ ý), token sai, relay sập — các trường
hợp đó tin vẫn an toàn trong PostgreSQL nhưng phải khôi phục thủ
công (xem ADR-0016 §4, `docs/deployment/hook.md` §5).

Lịch sử: ADR-0011 §3 quy định cron chạy `hook.sh --once` mỗi 60
giây, nhưng cron đó chưa bao giờ được đăng ký — và cron chạy
`hook.sh --once` cũng không thể đánh thức worker (ngoài harness
không có runtime `wake`; chế độ test chỉ ghi payload vào
`results/wakes.jsonl`). ADR-0014 §3 đề xuất cron mà chính lượt
chạy cron làm việc của worker; ADR-0016 bác đề xuất đó vì tốn
quota và triển khai cổng staleness qua harness thay thế.

## Đăng ký / chạy hook thật

Tóm tắt (chi tiết đầy đủ ở `docs/deployment/hook.md`):

```bash
# 1. Cấp token riêng cho agent (admin) rồi lưu vào file quyền 600:
install -m 600 /dev/null ~/.config/kanso-relay/token
printf '%s' 'kr_...' > ~/.config/kanso-relay/token

# 2. Chạy thử một chu kỳ ở chế độ test (không wake worker thật):
KANSO_RELAY_URL=http://localhost:3000 \
KANSO_RELAY_TOKEN_FILE=~/.config/kanso-relay/token \
HOOK_BASE_DIR=~/.kanso-relay/hook \
bash apps/hook/hook.sh --once

# 3. Chạy nền tự poll mỗi 10 giây:
KANSO_RELAY_URL=http://localhost:3000 \
KANSO_RELAY_TOKEN_FILE=~/.config/kanso-relay/token \
HOOK_BASE_DIR=~/.kanso-relay/hook \
bash apps/hook/hook.sh --loop

# 4. Dưới Hatch runtime thật (khi đăng ký hook với runtime):
#    cài wrapper + definition theo docs/deployment/native-hook.md
#    (definition bắt đầu DISABLED, dry-run trước rồi mới enable).
#    WAKE_COMMAND=hatch và HATCH_HOOK_RUNTIME do wrapper set sẵn.
```

## Kiểm thử

```bash
bash apps/hook/hook.test.sh        # stub relay local (python3 stdlib), 37 checks:
                                    # silent khi trống, 1 wake cho burst 3,
                                    # chặn trùng + hết hạn TTL thì wake lại,
                                    # relay chết / 401 -> exit 0 không wake,
                                    # serialisation khi worker bận, dry-run,
                                    # lỗi cấu hình exit 2, chế độ --loop,
                                    # token và nội dung tin không xuất hiện
                                    # trong log/payload
bash apps/hook/hook.live-test.sh   # kiểm thử tay với API thật (cần API
                                    # đang chạy + token sender/recipient);
                                    # gửi tin thật (giả lập), wake, ack,
                                    # dọn sạch hàng đợi sau khi xong
```

### Worker giả lập + runtime giả lập (M5 — kiểm chứng phục hồi)

`sim-worker.sh` là worker đồng bộ thay cho worker thật: nhận payload
wake (chỉ ID), đọc tin đã claim qua MCP tool `inbox`
(`status=claimed`), kiểm tra đủ ID rồi ack qua MCP tool `ack`, ghi
một dòng JSON thời gian (`wake_start_ms` / `inbox_read_ms` /
`ack_ms`) vào `$SIM_WORKER_LOG` để đo độ trễ và đếm effect.
`sim-runtime.sh` là runtime Hatch **giả lập** — chỉ để chạy được
đường `WAKE_COMMAND=hatch` của hook trong kiểm thử: hàm `wake` của
nó gọi đồng bộ `sim-worker.sh` (block tới khi worker xong, đúng hợp
đồng ADR-0011 **cho runtime giả lập**). Hai file này chứng minh phía
hook đúng khi có runtime cung cấp `wake` đồng bộ; chúng **không**
chứng minh runtime Hatch thật hoạt động như vậy — runtime thật
**không** block: `wake()` của nó in `HATCH_HOOK_RESULT` rồi thoát
ngay, harness sinh worker sau đó (ADR-0014). Vì vậy flock chỉ giữ
qua chu kỳ poll, và `record_seen` phải chạy *trước* `dispatch_wake`
(xem `docs/recovery/recovery-verification.md` §1, đã sửa ngày
2026-12-08: kết luận M5 cũ "không có file runtime wake nào" là sai;
điều còn mở là kiểm chứng end-to-end với definition đã đăng ký).
Chạy toàn bộ kiểm chứng phục hồi M5:

```bash
bash scripts/m5-recovery-verify.sh   # xem docs/recovery/recovery-verification.md
```

## Trạng thái

**M5 — phục hồi (2026-12-08, `scripts/m5-recovery-verify.sh`).**
Kill/restart API và PostgreSQL, kill hook và outbox giữa chừng, lease
hết hạn thật sau 300 giây wall-clock, backup/restore thật, và mô phỏng
mất môi trường (dừng PostgreSQL, xóa `node_modules`, dỡ pnpm) rồi khôi
phục một lệnh bằng `scripts/bootstrap-dev.sh` — đều PASS với 0 mất,
0 trùng effect (xem `docs/recovery/recovery-verification.md`). Còn mở:
kiểm chứng wake thật **end-to-end với definition đã đăng ký** (M-1
vẫn FAIL với lý do đúng: chưa từng chạy chuỗi đầy đủ — kết luận M5
cũ "không gọi được wake thật vì không có file runtime wake nào" đã
được sửa ngày 2026-12-08, xem ADR-0014), phục hồi sau thay VM thật,
và xoay vòng backup
7 ngày (mới chỉ là policy + hằng số, chưa có job thực thi). Cơ chế
wake thật đã được xác định lại ngày 2026-12-08 (ADR-0014 — giao thức
stdout của harness qua `~/hooks/runtime/hatch_hook_runtime.sh`,
không qua binary `hatch`); còn mở là **kiểm chứng end-to-end với
definition đã đăng ký** (task WAKE-REUSE-2026-12-08). Fallback đã
được triển khai ngày 2026-12-08 (ADR-0016 — hook staleness-gated
poll 60 giây qua harness, không phải cron; đề xuất cron-worker bị
bác vì tốn quota) — xem `docs/deployment/hook.md` §5.
