# Đội D — P6 Windows durability + P7 Gate 0 successor binding

Ngày: 30/12/2026. Nguồn: kế hoạch một tin thật qua daemon v3 mục 3
và bảng prerequisite P6/P7. Branch: `feat/daemon-p6p7-windows-gate0`
(base `63b9af2`, head tích hợp activation AC-03-R1).

## Trạng thái, nói thẳng

- **P6 vẫn OPEN.** Chưa có native Windows binding nào được link;
  trên `win32` mọi thao tác durability vẫn fail-closed
  `native_unavailable`, chưa tuyên bố durability nào. Phần Hanah
  trong branch này là **evidence contract + validator + test** để
  lần chạy Windows nộp bằng chứng kiểm chứng được, không phải
  bằng chứng Windows đã đạt.
- **P7 vẫn OPEN.** Chưa tạo credential/registration/binding cho
  phiên Codex hiện tại, chưa own-resource verification thật.
  Registration/node tk7 ngày 29/12 là bằng chứng lịch sử của phiên
  đó; successor **không thừa hưởng** token, registration, Pool
  lease hay journal của tk7.
- Branch này **không** exact-run, không gửi tin thật, không đổi
  route, không claim/ACK, không bật daemon. Route vẫn `legacy`,
  daemon vẫn tắt/disabled trong mọi evidence Gate 0.
- Approval provisioning/qualification riêng (plan v3 mục 5) **chưa
  có** cho P6/P7. Trước mỗi hành động có tác động phía
  Windows/Codex (tạo credential/registration, gắn native
  artifact, tạo journal, chạy native qualification, cấp Pool
  lease) phải có phê duyệt bao phủ đúng
  hành động/recipient/session/artifact đó. Packet này không cấp
  quyền đó.

## Phần Hanah đã chuẩn bị trong branch

| File | Nội dung |
|---|---|
| `packages/local-daemon/src/evidence-common.ts` | Helper fail-closed: exact field set, digest, freshness, quét secret/absolute path trong evidence |
| `packages/local-daemon/src/successor-binding.ts` | `validateSuccessorBindingEvidence`: đối chiếu bundle Gate 0 với expectation exact từ scope đã duyệt |
| `packages/local-daemon/src/windows-durability-evidence.ts` | `validateWindowsDurabilityEvidence` + danh sách case bắt buộc P6 |
| `packages/local-daemon/test/qualification-evidence.test.cjs` | 9 test simulated: đường đạt + thừa hưởng tk7, stale, route/daemon live, thiếu crash case, fresh-submit, power-loss overclaim |

Validator chỉ chứng minh **hình dạng evidence và binding khớp
expectation**. Nó không chạy hành động Windows/Codex, không tạo
credential, và verdict `ok` không tự mở exact-run/đổi route/claim.

## P7 — Evidence phía Codex session phải nộp

Chỉ chạy sau khi Owner duyệt scope Gate 0 cho đúng phiên hiện tại.
Expectation phía Hanah chốt từ scope đó: `approvalId`,
`recipientId`, `nodeId`, `registrationId`,
`registrationGeneration`, `sessionGeneration`, digest của
home/thread/workspace/session, `model`, `policyDigest`,
`providerVersionPin`, `routeKind`, và ID predecessor tk7 để chặn
tái dùng. Home/thread/workspace/session chỉ nộp dạng
`sha256:<hex>`, không nộp đường dẫn hay ref thô ra ngoài máy.

Bundle `gate0_successor_binding_evidence` (schema v1) gồm:

1. `approval`: đúng approval/scope `gate0_successor_binding`,
   recipient, registration, session digest, chưa hết hạn.
2. `binding`: node/registration/generation/recipient/provider
   `codex`/route kind khớp expectation; **`routeState: legacy`**,
   **`daemonState: disabled`**; session generation, home, thread,
   workspace, model, policy, version pin khớp exact. Registration
   hoặc node trùng predecessor tk7 bị từ chối.
3. `credential`: `provenance` là `fresh_provisioned` hoặc
   `fresh_rotated`; `tokenRef` phải nằm trong namespace
   `token-ref:<id>` (không bao giờ là giá trị token; chuỗi dạng
   credential như `kv_…`, `ghp_…`, JWT hay hex dài bị từ chối kể cả
   trong namespace); định dạng credential thật của issuer —
   `kr_`/`kn_`/`kv_` + 64 hex — bị từ chối ở mọi field/key trong
   bundle (kể cả `provenanceRef` phía P6), không echo giá trị lỗi,
   còn prefix ngắn đơn độc không phải credential đã cấp;
   `predecessorTokenReused`,
   `predecessorRegistrationReused`, `predecessorLeaseReused` đều
   `false`; `inheritedFrom: null`. Cấm đọc/copy/decrypt/reuse
   token predecessor để chứng minh bất cứ điều gì.
4. `ownResourceVerification`: method `own_resource_metadata`,
   result `match`, đúng node/registration/generation/recipient/
   session generation, route `legacy`, daemon `disabled`, và
   `verifiedAt` tươi trong 15 phút khi Hanah kiểm. Verification
   của phiên cũ hoặc metadata của agent khác không thay thế được.

Thiếu một trường, thừa một trường, có secret/absolute path, hoặc
bất kỳ mismatch nào đều fail-closed với reason code; không sửa
evidence cho khớp, chạy lại verification thật rồi nộp bundle mới.

## P6 — Evidence phía Windows phải nộp

Chỉ chạy sau approval qualification riêng, trên đúng Windows
build, volume NTFS, storage và service account dự kiến chạy
daemon, **dữ liệu synthetic/nonce only**, runtime không admin,
provisioning tách khỏi runtime. Native artifact phải có tên,
SHA-256 và provenance ref; hash phải khớp expectation Hanah chốt
trước, `linked: true` mới thôi `native_unavailable`.

Bundle `windows_durability_qualification_evidence` (schema v1)
gồm environment (platform `win32`, build, `NTFS`, digest của
storage scope và service-account SID, registration/generation,
daemon build digest, config digest, native artifact), layout
(state/journal/anchor ba thư mục tách nhau, ngoài project repo,
nộp dạng digest), và bốn nhóm case — mỗi case `result: pass`,
`observedReasonCode` đúng semantics của chính case đó (bảng
`REQUIRED_CASE_REASONS` trong code; `refused_as_expected` chung
chung hay reason của case khác đều từ chối), evidence digest;
thiếu/thừa/trùng case đều từ chối. Verdict phân biệt
`failureKind: schema` (bundle sai hình dạng/clock/ref, chưa chứng
minh gì) với `qualification` (đúng hình dạng nhưng chưa đạt:
stale, mismatch, case chưa pass), `mixed` khi cả hai. Clock phía
validator (`nowMs`, max-age) phải finite — NaN/Infinity/âm fail
closed, không tắt được cổng freshness:

1. **Guard (14 case):** ACL broad grant, DACL không protected,
   sai owner SID, foreign grant, SYSTEM không có installer
   policy, junction, symlink, mount point, hardlink > 1, ADS,
   reserved name, long path, identity swap, thiếu native
   inspector — tất cả phải refuse **trước khi ghi byte nào**.
2. **Single-writer lock (3 case):** process thứ hai bị từ chối;
   holder chết thì OS release `LockFileEx`; không xóa stale lock
   bằng tay.
3. **Ordering (6 case):** append + `FlushFileBuffers` trước khi
   publish anchor; tmp anchor flush trước move; move không dùng
   `REPLACEFILE_WRITE_THROUGH`; anchor verify lại bằng handle;
   file flush không được tuyên bố là namespace persistence; DACL
   protected owner-only tạo atomic lúc `CREATE_NEW`.
4. **Crash recovery (13 ranh giới):** journal before-append
   (chỉ `not_recorded` khi đã kiểm server continuity), append
   partial, appended-not-flushed, flushed-anchor-unpublished,
   anchor publish outcome unknown (`unknown_publication_held`),
   admission granted trước submit, submit started outcome
   unknown (`in_doubt`), evidence trước canonical
   (`canonical_pending`), ACK outcome unknown (`ack_unknown`),
   disk full, sharing violation/antivirus lock, anchor
   ahead/divergent, journal/anchor missing. Mọi ranh giới:
   `freshSubmitAllowed: false`; ngoài before-append,
   `recordedIntentKept: true`; classification phải đúng bảng
   trong code, không đổi tên trạng thái để báo đạt.

**Power-loss:** mặc định `powerLossClaim: not_claimed` và
`powerLossCases: []` — process-kill đạt không suy ra power-loss.
Chỉ khi chạy đủ machine restart, VM hard power-off, ghi nhận
storage write-cache và chứng minh namespace persistence trong
đúng scope OS/filesystem/storage đã ghi, mới được nộp
`qualified_scoped` kèm đủ 4 case; validator từ chối overclaim
thiếu case.

## Thứ tự chạy và dừng

1. Codex review branch/packet này (Gate 1 material), verdict nêu
   rõ phần simulated và phần chưa chạy Windows/Codex thật.
2. Owner duyệt riêng scope provisioning/qualification P6/P7
   (plan v3 mục 5). Chưa duyệt thì không tạo
   credential/registration/journal, không gắn native artifact,
   không chạy qualification.
3. P7 trước hoặc song song P6 tùy scope duyệt; evidence P6 phải
   bind đúng registration/generation của successor đã qua Gate 0,
   không bind registration tk7.
4. Một case an toàn fail là dừng gate đó, giữ evidence, sửa và
   chạy lại case liên quan; không đi tiếp bằng hy vọng lỗi tự hết,
   không gửi tin thật để thử.
5. Cả P6 và P7 đạt vẫn chưa mở exact-run: còn P1–P5, P8–P10 và
   Owner duyệt exact-run riêng theo plan v3.

## Kiểm chứng phía Hanah đã chạy

- Build `tsc -p packages/local-daemon/tsconfig.json`: đạt.
- `qualification-evidence.test.cjs`: 9/9 đạt.
- Regression durability/operator/windows-policy/
  registration-pool: 37/37 đạt.
- Chưa chạy: native Windows thật, Gate 0 verification thật,
  exact-run, tin thật, đổi route — tất cả ngoài scope branch này.
