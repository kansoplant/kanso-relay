# Daemon tự quản nhóm tài khoản (account groups), bỏ Pool — kế hoạch v0.7

Ngày: 2027-01-02. Baseline: main `1b906675f327f0674c74ea513ab34ab5766554df`
(PR #133 owned runtime + PR #134 Windows bootstrap đã merge, trial deploy
healthy, legacy route vẫn là đường chính, daemon chưa claim việc thật).

Trạng thái triển khai (cập nhật khi đưa vào repo, 2027-01-02): bản v0.7
(§9 sửa bốn điểm review của v0.6) đã được Codex review APPROVED; Owner
duyệt triển khai song song trên branch `feat/account-groups-no-pool`.
Slice A (config v2, registry/selection/reservation, xóa Pool adapter,
claimable khóa cứng `false`), Slice B (probe `account/rateLimits/read`,
CLI account, canonical identity check) và tích hợp supervisor
(reservation grant accountId/epoch/home, markChildCreated + exitProof,
probe mặc định qualified=false, CLI group/account ở entrypoint) đã xong
trong working tree; Hanah tích hợp, Codex review. Claimable vẫn khóa
cứng tới qualification Windows. Chưa merge, chưa deploy, chưa provision,
chưa đăng nhập tài khoản thật, chưa shadow, chưa gửi tin thật, chưa
cutover — mỗi bước đó vẫn duyệt riêng như §7. Quyết định kiến trúc:
`docs/adr/0053-daemon-account-groups-no-pool.md`. Shadow, khi được
duyệt, chỉ là observation: không claim, không submit, không ACK.

Hướng Owner chốt 2027-01-02: daemon không phụ thuộc app Pool nữa; daemon
tự quản các nhóm tài khoản cách ly theo dự án/Relay, thêm tài khoản vào
một nhóm không ảnh hưởng nhóm dự án khác. Kế hoạch này thay phần Pool
trong thiết kế v0.5; các phần còn lại của v0.5 giữ nguyên (daemon tự mở
và sở hữu phiên Codex, registry, journal/claim/ACK, approval broker,
send grant 25 giây, artifact pinning, Windows bootstrap/Gate 3).
Tài liệu này không tự cấp quyền code, merge, deploy, provision, đăng
nhập tài khoản, gửi tin thật hay cutover.

## 1. Cái gì bị bỏ, cái gì giữ

Bỏ hẳn khỏi đường daemon:
- Pool endpoint, Pool credential reference, lease acquire/activate/
  renew/release, lease token, rejected-lease recovery.
- `profileHomes` do Pool cấp, quy tắc profile `tkN` khớp launcher N,
  Pool profile inspect và Pool quota shape (`stale`, `lastProbeAt`,
  `rateLimits` lồng nhau) làm nguồn sự thật.
- Mọi corroboration binding qua Pool.

Giữ nguyên không đổi:
- Supervisor sở hữu child/thread/registry; delivery sidecar observe-only.
- Claim gate fail-closed, in-doubt không gửi lại trên phiên thay thế,
  không rebind âm thầm, không thừa hưởng registration/credential.
- Quota phải tươi (cap 600 giây), unknown/stale/exhausted thì không claim.
- KANSO Relay vẫn là trung tâm queue/identity/claim/journal/ACK/audit.
- Pool/watcher cũ vẫn phục vụ legacy route cho tới cutover đã duyệt;
  daemon chỉ đơn giản là không gọi Pool. Không chạy hai hệ vô hạn:
  cutover xong thì bỏ đường cũ như đã chốt.

## 2. Mô hình nhóm tài khoản

- `AccountGroup`: `groupId` (daemon mint), nhãn dự án/Relay binding,
  thư mục state riêng của nhóm, danh sách tài khoản, trạng thái
  enabled/disabled. Một nhóm gắn với một dự án/Relay recipient binding.
- `Account`: `accountId` (daemon mint, không dùng tên tk của Pool),
  nhãn hiển thị do Owner đặt, `CODEX_HOME` riêng nằm trong thư mục
  nhóm, trạng thái `login_required | ready | disabled | exhausted |
  quarantined`, snapshot quota gần nhất + thời điểm probe, launch đang
  giữ tài khoản (nếu có).
- Cách ly cứng:
  - Một tài khoản thuộc đúng một nhóm; một home thuộc đúng một tài
    khoản; không hai tài khoản dùng chung home, không hai nhóm dùng
    chung thư mục state/registry/journal.
  - Thêm/xóa/disable tài khoản ở nhóm A không sửa config, registry hay
    quota của nhóm B; mỗi nhóm có revision config và lock riêng.
  - Nhóm lỗi/quarantine không chặn nhóm khác; binding in-doubt chỉ
    chặn binding đó như v0.5.
  - Chuyển tài khoản sang nhóm khác là thao tác tường minh: retire
    phiên, đóng registration cũ, đăng ký lại ở nhóm mới; không move
    âm thầm, không copy/swap `auth.json` giữa các home.
- Một tiến trình supervisor có thể host nhiều nhóm, mỗi nhóm là một
  đơn vị registry/journal/lock độc lập; v1 vẫn một phiên serial cho
  mỗi binding, in-flight = 1 cho mỗi binding.

## 3. Đăng nhập và sở hữu home

- Daemon không lưu mật khẩu, không chứa secret text trong config,
  registry, log hay Relay. Config chỉ tham chiếu đường dẫn home.
- Thêm tài khoản: CLI `account add --group <id> --label <nhãn>` tạo
  home riêng với ACL bảo vệ, trạng thái `login_required`; Owner tự
  đăng nhập tương tác trong đúng home đó bằng luồng đăng nhập của
  provider. Daemon chỉ kiểm tra trạng thái đăng nhập/quota qua probe
  đọc-only, không tự đăng nhập thay.
- Không import home/auth từ Pool theo mặc định: tài khoản daemon là
  home mới, đăng nhập mới. Một home tại một thời điểm chỉ có một chủ:
  hoặc Pool/watcher cũ, hoặc một nhóm daemon; registry ghi rõ chủ sở
  hữu, daemon từ chối home đang thuộc hệ khác.
- Xóa tài khoản chỉ khi không có phiên active và không có settlement
  chưa rõ; mặc định archive home, không xóa cứng, cần Owner xác nhận
  riêng nếu muốn xóa thật.

## 4. Chọn tài khoản và reservation cục bộ (thay lease)

- Khi cần mở phiên, supervisor chọn trong đúng nhóm của binding:
  lọc tài khoản `ready`, đã đăng nhập, quota tươi và chưa cạn, không
  bị giữ, không disabled/quarantined; xếp theo quota còn lại giảm dần,
  hòa thì tài khoản lâu chưa dùng nhất trước. Không mượn tài khoản
  của nhóm khác kể cả khi nhóm mình hết quota — hết quota thì dừng
  nhận việc và báo, không tràn sang nhóm khác.
- Lease Pool được thay bằng **reservation cục bộ**: bản ghi bền trong
  registry của nhóm gồm `accountId`, `launchId`, epoch tăng dần,
  thời điểm giữ, heartbeat của supervisor. Giữ tài khoản bằng lock
  file tạo độc quyền qua boundary Windows đã bảo vệ; một tài khoản
  tối đa một reservation active.
- Vòng đời launch đổi tên trạng thái, giữ nguyên thứ tự an toàn:
  `spawn_intent -> account_reserved -> child_created ->
  thread_acknowledged -> registered -> active -> retiring -> closed`;
  reservation chỉ nhả sau khi chứng minh child đã thoát. Settlement
  chưa rõ thì tài khoản ở trạng thái unresolved/quarantined, không mở
  phiên thứ hai trên cùng tài khoản; tài khoản khác trong nhóm vẫn
  dùng được cho binding khác, nhưng tin in-doubt không bao giờ gửi
  lại trên phiên thay thế.
- Renew lease thành heartbeat reservation cục bộ; mất heartbeat,
  epoch lệch hoặc config disable tài khoản/nhóm giữa chừng thì dừng
  claim mới, fence binding, settle trung thực rồi retire như v0.5.
  Send grant 25 giây giữ nguyên, nay gắn với epoch reservation thay
  vì Pool lease; thu hồi sau spawn trong cửa sổ grant vẫn là residual
  đã chấp nhận, không mô tả thành thu hồi tức thì.
- Crash recovery: đối chiếu registry + reservation + creation receipt
  trước mọi spawn mới; không tự nhận nuôi child lạ, không spawn đôi.

## 5. Quota do daemon tự đo

- AgentWorkforce open core không có lớp chọn tài khoản theo usage, nên
  KANSO tự xây probe — đây là phần tự chế duy nhất được biện minh,
  vì không còn Pool và upstream không cung cấp.
- Probe đọc-only qua app-server của chính home đó (đã có bằng chứng
  28/12/2026: profile đọc được account/rate-limit qua app-server),
  không mở turn, có deadline, chạy ngoài event loop của supervisor.
  Cách gọi chính xác tại pin phải được qualify trên Windows trước khi
  tin; không suy diễn API chưa kiểm chứng.
- Snapshot quota ghi kèm thời điểm probe thật; claim gate và final
  gate kiểm lại độ tươi (cap 600 giây, lệch tương lai tối đa 5 giây),
  cả hai cửa sổ giới hạn đều chưa cạn mới được claim. Probe lỗi,
  thiếu dữ kiện hoặc shape lạ đều thành `quota_unknown` và từ chối
  claim, không mặc định khả dụng.
- Probe theo nhu cầu (trước khi chọn tài khoản và trước claim khi
  snapshot cũ) thay vì polling liên tục; status hiển thị quota đã
  redact, không lộ danh tính đăng nhập.

## 6. Config và CLI

- Config schema v2: bỏ `pool` và `profileHomes`; thêm `accountGroups`
  (groupId, binding, stateRoot, accounts[] gồm accountId/label/home/
  enabled). Config v1 còn Pool bị từ chối rõ ràng kèm hướng migrate,
  không chạy song song hai chế độ chọn tài khoản.
- CLI tối thiểu: `group add/list`, `account add/list/disable/enable/
  remove`, `status` redact theo nhóm. Mọi thay đổi config publish qua
  manifest commit pointer như v0.5; revision trộn không claim được.
- Provision vẫn chỉ là machine setup: tạo state root và thư mục nhóm,
  pin helper/artifact, không spawn, không tạo runtime config/journal.
  Binding finalization sau thread + registration receipt như cũ;
  mỗi lần thay tài khoản vẫn cần bounded admin grant mới cho
  registration, không cache admin vô hạn.

## 7. Lát triển khai đề xuất (mỗi lát duyệt riêng)

1. **Lát A — thay Pool bằng nhóm/reservation**: config v2, group/
   account registry, selection + reservation + heartbeat, xóa Pool
   adapter và test Pool, giữ nguyên claim gate/send grant. Test mô
   phỏng: cách ly hai nhóm, thêm tài khoản nhóm A không đổi nhóm B,
   hết quota không tràn nhóm, reservation crash recovery, disable
   giữa phiên, in-doubt không gửi lại.
2. **Lát B — probe quota + CLI tài khoản**: probe đọc-only, add/list/
   disable/enable, login_required -> ready, status redact.
3. **Song song, không đổi**: artifact Windows thật + Gate 3
   namespace/lifetime/durability như packet 2027-01-02 đã duyệt.
4. **Qualification Windows**: hai nhóm thật, mỗi nhóm ít nhất một
   tài khoản đăng nhập thật; chứng minh chọn đúng nhóm, quota tươi,
   thay tài khoản khi cạn quota, crash giữa reservation.
5. Shadow -> một tin thật -> cutover: vẫn từng bước duyệt riêng,
   legacy là đường chính cho tới cutover, xong thì bỏ watcher/Pool
   khỏi đường vận hành.

## 8. Câu hỏi gửi Codex (một verdict)

1. Mô hình nhóm/reservation cục bộ có đóng đúng các bảo đảm mà Pool
   lease từng giữ (một tài khoản một phiên, không spawn đôi, settle
   khi crash) mà không cần app ngoài không?
2. Probe quota đọc-only qua app-server tại pin có khả thi và đủ tươi
   cho claim gate không, hay cần nguồn đo khác?
3. Cách ly nhóm theo dự án/Relay và quy tắc không tràn tài khoản giữa
   các nhóm có đủ cứng chưa; điểm nào còn rò rỉ chéo nhóm?
4. Lát A/B có đúng thứ tự gọn nhất không, phần nào nên cắt hoặc gộp
   để daemon sớm chạy thật thay vì thêm vòng vá?
5. Verdict: APPROVED hoặc CHANGES REQUESTED, blocker liệt kê một lượt,
   ES-21/ES-22 ghi rõ. Vòng này chỉ review kế hoạch, không cấp quyền
   code/merge/deploy/provision/đăng nhập/tin thật/cutover.

## 9. Bản v0.7 — sửa bốn điểm review, nguyên tắc tái dùng

Nguyên tắc Owner 2027-01-02: phần AgentWorkforce đã tốt/chứng minh thì
lấy về dùng, không chứng minh lại toàn bộ cơ chế. Chỉ review/test phần
KANSO thay hoặc nối: account group, quota probe, reservation,
claim/ACK/journal, Windows artifact/durability, điểm licence/closed
không lấy được. Chỗ Workforce yếu/đóng/vướng licence/không hợp KANSO
thì thay thẳng, nêu lý do, kiểm chứng đúng phần thay thế.

### 9.1 Xoay tài khoản giữ nguyên attempt chưa settle (P1-1)
- Binding/attempt chưa settle thuộc về launch/account cũ và không đổi
  chủ khi xoay. Xoay chỉ mở launch mới cho công việc mới; attempt
  in-doubt/unresolved không phát lại trên account mới, không thừa
  hưởng thread/registration/grant.
- Reconciliation barrier: trước khi binding nhận việc mới trên account
  thay thế, registry phải chứng minh attempt cũ đã settle
  (ACK/receipt khớp) hoặc đã quarantine tường minh kèm route handoff
  có điều kiện được Owner/Hanah chốt. Chưa qua barrier thì binding
  dừng claim, account cũ quarantined, account khác chỉ phục vụ
  binding khác.
- Route handoff ghi epoch cũ/mới, launch cũ/mới, lý do, người duyệt;
  không handoff âm thầm, không hai launch cùng claim một binding.

### 9.2 Cô lập theo canonical home + danh tính provider (P1-2)
- Khóa cô lập không phải accountId daemon tự mint: dùng canonical
  path của home (realpath, chống symlink/junction/reparse/hardlink
  alias trên Windows) cộng danh tính provider account quan sát được
  qua probe đọc-only (redact/hash trong registry, không lưu secret).
- Một canonical home và một provider identity chỉ thuộc một account
  trong một group trên máy; đăng ký trùng/alias/duplicate membership
  bị từ chối fail-closed, kể cả khác accountId/label/group.
- Đổi login trong home làm provider identity lệch registry thì
  account vào quarantined, dừng claim tới khi Owner xác nhận lại;
  không tự cập nhật danh tính.

### 9.3 Protocol quota probe thật (P1-3)
- Probe dùng đúng `account/rateLimits/read` của app-server tại pin
  provider đã qualify trên Windows, chạy trên chính home đó dưới
  reservation/probe-lock độc quyền của account (một chủ home tại một
  thời điểm, probe không tranh với phiên active; phiên active thì
  đọc qua kết nối supervisor đang sở hữu hoặc chờ retire).
- Không mở turn, deadline hữu hạn, parse fail-closed: thiếu cửa sổ,
  duration lệch, shape lạ, stale, exhausted đều là quota_unknown/
  exhausted và từ chối.
- Freshness tối đa 600 giây, lệch tương lai tối đa 5 giây, kiểm tra
  lại trước claim và ngay trước final frame; quá hạn giữa chừng thì
  không gửi frame, attempt là proven-not-submitted nếu chưa forward.

### 9.4 Migration Pool lease -> reservation, ranh giới lát (P2-4)
- Map contract: lease acquire -> reservation create độc quyền;
  activate -> thread_acknowledged+registered; renew -> heartbeat
  epoch; release -> chỉ sau verifyExit; rejected-lease recovery ->
  unresolved/quarantine + reconciliation barrier. Không còn lease
  token/Pool credential trong config v2; config v1 bị từ chối kèm
  hướng migrate, không dual-mode.
- Lát A: config v2 + registry/selection/reservation + xóa Pool
  adapter, nhưng ready/claim path bị khóa cứng (claimable=false)
  cho tới khi lát B có probe thật; không quota giả, không mặc định
  khả dụng để "chạy thử".
- Lát B: probe `account/rateLimits/read` + CLI account + canonical
  identity check; chỉ khi B qua qualification Windows mới mở
  claimable cho shadow, rồi một tin thật, rồi cutover — từng bước
  duyệt riêng.
