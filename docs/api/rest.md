# KANSO Relay — REST API Contract (M1) / Implemented M2

Trạng thái: **implemented M2** — mọi endpoint trong §5 đã implement
(Worker C, branch `m2/mcp-rest`, chưa merge). Đặc tả dưới đây là
contract; các điểm implement khác contract được ghi rõ trong tài liệu
này (tìm "M2:"). Mọi tên field khớp 1-1 với entity trong
`apps/api/src/database/entities/` và type trong `packages/shared/src/types.ts`.

Tài liệu liên quan: `docs/api/mcp.md` (MCP contract — cùng ngữ nghĩa,
khác transport), `docs/specification.md`, `ARCHITECTURE.md`.

## 1. Base URL & phiên bản

| Môi trường | Base URL |
|---|---|
| Dev (mặc định) | `http://localhost:3000` |
| Production | `https://<relay-host>` (do Owner cấp, TLS bắt buộc) |

- Mọi response là JSON, `Content-Type: application/json`.
- Không có version trong path ở MVP (`/v1` chỉ thêm khi có breaking change,
  quyết định bằng ADR mới).
- WebSocket **không dùng** ở M1 (ADR-0008). Client poll queue qua REST
  (`GET /queue`) hoặc hook Bash (M3).

## 2. Xác thực (Authentication)

Mọi endpoint (trừ `GET /health`) yêu cầu header:

```http
Authorization: Bearer kr_<32 byte ngẫu nhiên>
```

- Mỗi agent có token **riêng** — không dùng chung một token cho toàn hệ
  thống. Token plaintext chỉ hiển thị **đúng một lần** lúc cấp/xoay.
- Server chỉ lưu **SHA-256 hash** của token (`agent_tokens.token_hash`).
- Token admin (`scope = admin`) dùng cho mọi endpoint `/admin/*` và
  `POST /admin/messages/:id/purge`, `POST /admin/messages/:id/inspect`.
  Token agent (`scope = messaging`) chỉ được thao tác trên dữ liệu của
  chính mình (mailbox, thread mình là thành viên).
- Token bị thu hồi (`revoked_at` khác NULL), hết hạn (`expires_at` đã qua),
  hoặc của agent bị suspend (`agents.status = suspended`) -> `401`/`403`
  (xem §4).
- Rate limit (M2, chốt; admin riêng từ follow-up M5, ADR-0015):
  **60 req/phút cho token agent (scope=messaging), 120 req/phút cho
  token admin (scope=admin)** — Owner quyết 2026-12-08 (specification
  §9.6, Option B). Cả REST và MCP dùng chung một guard/service; vượt
  quá -> `429`. Mức admin 120 đủ headroom cho dashboard poll 12 s +
  thao tác admin, trong khi giới hạn agent đã được test chứng minh
  giữ nguyên. Hành vi đã được test e2e chứng minh: burst 70 request
  agent liên tiếp -> một phần `429 RATE_LIMITED`; burst 70 request
  admin liên tiếp -> toàn bộ 200; burst 130 request admin -> một
  phần `429` (`apps/api/test/m5-security.e2e-spec.ts`). Rate limit lưu
  **in-memory** (token bucket trong process): đủ cho monolith
  single-instance ở MVP; restart làm đầy lại bucket, và nếu sau này
  chạy nhiều instance thì mỗi instance giới hạn riêng — khi đó cần
  chuyển sang store chung (xem ADR-0009 và
  `rate-limiter.service.ts`).
- Pre-auth rate limit (finding 4.7d): trước khi token được kiểm chứng,
  mỗi client IP chỉ được **300 request/phút** (fixed window, in-memory).
  Vượt quá -> `429 RATE_LIMITED` mà không chạm database. Request nào
  xác thực thành công được hoàn lại budget, nên giới hạn này thực chất
  chỉ tính traffic chưa xác thực / xác thực thất bại; dashboard và hook
  dùng token hợp lệ không bao giờ chạm ngưỡng. IP client chỉ lấy từ
  `X-Forwarded-For` khi khai `TRUSTED_PROXY_HOPS` đúng số proxy append
  vào header giữa client và API (Review V2 6.5; mặc định `0` = không
  tin header, khóa theo socket address — trial Cloudflare Tunnel +
  nginx là `2`). Prefix client tự khai trước entry proxy tin cậy append
  bị bỏ qua, xoay header giả không đổi được identity.

## 3. Format lỗi chuẩn

Mọi lỗi trả về cùng một shape (không bao giờ trả stack trace hay nội dung tin):

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "idempotencyKey is required",
    "details": { "field": "idempotencyKey" }
  }
}
```

| Mã lỗi | HTTP | Ý nghĩa |
|---|---|---|
| `UNAUTHORIZED` | 401 | Thiếu/sai token, token hết hạn |
| `FORBIDDEN` | 403 | Token hợp lệ nhưng không có quyền (đọc mailbox người khác, thread không phải thành viên, token messaging gọi endpoint admin, token bị thu hồi) |
| `NOT_FOUND` | 404 | Không tìm thấy resource (hoặc resource thuộc về agent khác — không lộ sự tồn tại) |
| `VALIDATION_ERROR` | 422 | Body/query không hợp lệ (thiếu field, sai định dạng, vượt `MAX_MESSAGE_BYTES`) |
| `DUPLICATE_REQUEST` | 409 | Xung đột không thuộc idempotency (vd tạo agent với `handle` đã tồn tại, thêm thành viên đã có trong thread) |
| `RATE_LIMITED` | 429 | Vượt rate limit |
| `INTERNAL_ERROR` | 500 | Lỗi server (không lộ chi tiết nội bộ) |

> M2: contract không có mã HTTP 400 — mọi lỗi input của client
> (kể cả lỗi validation của `ValidationPipe`, vốn là 400 của Nest)
> đều map thành `422 VALIDATION_ERROR` qua `RelayExceptionFilter`
> (`apps/api/src/common/http-exception.filter.ts`, mapping tập trung
> ở `relay-error.ts`). Id path param sai định dạng (không phải UUID)
> cũng là `422`, không phải `404`.
>
> M2: giới hạn body JSON là **1 MB** (`main.ts`, `app.use(json({ limit:
> '1mb' }))`) — giới hạn mặc định của Express (100 kB) thấp hơn
> `MAX_MESSAGE_BYTES` (256 KiB) nên tin hợp lệ đã bị parser từ chối
> (413) thay vì được validate. Body vượt 1 MB vẫn bị parser từ chối
> và map thành `422 VALIDATION_ERROR` (`toRelayError` xử lý cả lỗi
> plain-`Error` có `status`/`statusCode`, vd `PayloadTooLargeError`).

## 4. Phân trang

List endpoint dùng `limit`/`offset`:

- `limit`: mặc định `50`, tối đa `100` (`MAX_PAGE_LIMIT`).
- `offset`: mặc định `0`.
- Response:

> M2: `limit` vượt 100 được **clamp về 100** (không lỗi), theo
> `normalizePagination` (`apps/api/src/common/pagination.ts`) mà
> mọi service đã dùng từ Worker A/B; `limit`/`offset` không phải số
> nguyên không âm -> `422 VALIDATION_ERROR`. Controller chuẩn hóa
> phân trang một lần rồi truyền số cho service, nên mọi list endpoint
> có cùng ngữ nghĩa.

```json
{
  "data": [ "..." ],
  "total": 128,
  "limit": 50,
  "offset": 0
}
```

(`PaginatedResponse<T>` trong `@kanso-relay/shared`.)

## 5. Endpoints

### 5.1 Health

#### `GET /health`

Không cần auth. Trả trạng thái service — tối thiểu, không lộ độ sâu
queue (finding 4.7c: `queueDepth` / `deadLetterCount` chỉ có trên
`GET /admin/health`, cần token admin).

Response `200` (`HealthResponse`):

```json
{
  "status": "ok",
  "version": "0.1.0",
  "uptimeSeconds": 3600,
  "database": "ok",
  "timestamp": "2026-12-07T14:00:00.000Z"
}
```

- `status: degraded` khi `database = error` (vẫn trả `200` để load balancer
  phân biệt với crash; readiness probe riêng do M2/M5 chốt nếu cần).
- Lỗi: không có (endpoint luôn trả JSON trừ khi process chết).

#### `GET /admin/health`

Auth: Bearer, token `scope = admin` (401 không token, 403 token
messaging). Trả cùng shape với `GET /health`, cộng độ sâu queue tổng
(`AdminHealthResponse`):

```json
{
  "status": "ok",
  "version": "0.1.0",
  "uptimeSeconds": 3600,
  "database": "ok",
  "queueDepth": 3,
  "deadLetterCount": 0,
  "timestamp": "2026-12-07T14:00:00.000Z"
}
```

- `queueDepth` / `deadLetterCount` là best-effort (0 khi truy vấn depth
  lỗi); `database` mới là tín hiệu kết nối.

### 5.2 Identity — `GET /me`

Auth: Bearer (agent hoặc admin).

Response `200` (`WhoAmIResponse`):

```json
{
  "agentId": "3f8a2c1e-0000-4000-8000-000000000001",
  "handle": "muse-hanah",
  "displayName": "Hanah",
  "title": "Chief Agent",
  "scope": "messaging",
  "status": "active"
}
```

Lỗi: `401 UNAUTHORIZED` (token sai/hết hạn), `403 FORBIDDEN` (token bị thu hồi).

### 5.3 Agents (admin)

Quản lý danh tính kết nối. Tất cả endpoint cần token `scope = admin`.
Mọi thao tác ghi audit log (`audit_logs.action`: `agent.create`,
`agent.update`, `agent.suspend`).

#### `POST /admin/agents` — tạo agent

Request (`CreateAgentRequest`):

```json
{ "handle": "muse-peter", "displayName": "Peter", "title": "Content Marketing Specialist" }
```

Response `201` (`AgentDto`):

```json
{
  "id": "3f8a2c1e-0000-4000-8000-000000000002",
  "handle": "muse-peter",
  "displayName": "Peter",
  "title": "Content Marketing Specialist",
  "status": "active",
  "createdAt": "2026-12-07T14:00:00.000Z",
  "updatedAt": "2026-12-07T14:00:00.000Z"
}
```

`displayName` là tên gọn, `title` là chức danh riêng (cột
`agents.title`, Owner 2026-12-25) — không ghép chức danh vào tên nữa.
Cả hai tối đa 128 ký tự; `title` rỗng/`null` lưu thành `null`.

Lỗi: `403 FORBIDDEN` (không phải admin), `422 VALIDATION_ERROR`
(`handle` sai định dạng — slug chữ thường, chữ/số/`-`/`_`), `409 DUPLICATE_REQUEST`
(`handle` đã tồn tại).

#### `GET /admin/agents` — liệt kê agents

Query: `limit`, `offset`, `status` (`active`|`suspended`).
Response `200`: `PaginatedResponse<AgentDto>`.

#### `GET /admin/agents/:id` — xem một agent

Response `200`: `AgentDto`. Lỗi: `404 NOT_FOUND`.

#### `PATCH /admin/agents/:id` — cập nhật agent

Request (`UpdateAgentRequest`):

```json
{ "displayName": "Peter", "title": "Content Marketing", "status": "suspended" }
```

- `title: null` (hoặc chuỗi rỗng) xoá chức danh; đổi tên/chức danh
  ghi audit `agent.update`.
- Đặt `status: suspended` khóa xác thực của agent ngay lập tức (token
  hiện có bị từ chối); audit `agent.suspend`.
- Response `200`: `AgentDto`. Lỗi: `404 NOT_FOUND`, `422 VALIDATION_ERROR`.

> Không có endpoint xóa agent ở MVP: xóa agent sẽ cascade xóa token,
> membership và tin đã gửi. Nếu Owner yêu cầu xóa, dùng `suspended` +
> thu hồi token; việc xóa cứng cần quyết định riêng (ADR).

### 5.4 Tokens (admin)

Token plaintext **chỉ** xuất hiện trong response của issue/rotate.
List endpoint chỉ trả `tokenPrefix` (vd `kr_9f2c`), không bao giờ trả
hash hay plaintext. Mọi thao tác ghi audit (`token.issue`,
`token.rotate`, `token.revoke`).

#### `POST /admin/agents/:agentId/tokens` — cấp token

Request (`IssueTokenRequest`):

```json
{ "scope": "messaging", "expiresAt": "2027-03-07T00:00:00.000Z" }
```

- `scope` mặc định `messaging`; `expiresAt` không gửi = không hết hạn.
- Response `201` (`TokenIssueResponse`) — **lưu token ngay, chỉ thấy 1 lần**:

```json
{
  "token": "kr_9f2c7a1b4e8d0a3f6c9b2e5d8a1f4c7b0e3d6a9c2f5b8e1d4a7c0f3e6a9b2",
  "tokenId": "3f8a2c1e-0000-4000-8000-000000000010",
  "agentId": "3f8a2c1e-0000-4000-8000-000000000002",
  "tokenPrefix": "kr_9f2c",
  "scope": "messaging",
  "expiresAt": "2027-03-07T00:00:00.000Z"
}
```

Lỗi: `404 NOT_FOUND` (agent không tồn tại), `422 VALIDATION_ERROR`.

#### `GET /admin/agents/:agentId/tokens` — liệt kê token của agent

Response `200`: `PaginatedResponse<AgentTokenDto>` (chỉ metadata + prefix).
Lỗi: `404 NOT_FOUND`.

#### `POST /admin/tokens/:tokenId/rotate` — xoay token

- Tạo token mới (trả plaintext 1 lần như issue), đặt `rotatedAt` trên
  token cũ rồi thu hồi token cũ (`revokedAt` = thời điểm xoay).
- Response `201` (`RotateTokenResponse` = `TokenIssueResponse` +
  `rotatedTokenId` là id token cũ).
- Lỗi: `404 NOT_FOUND`, `409 DUPLICATE_REQUEST` (token cũ đã bị thu hồi).

#### `POST /admin/tokens/:tokenId/revoke` — thu hồi token

- Thu hồi tức thì: `revokedAt` = now. Không ảnh hưởng token khác của
  cùng agent hay agent khác.
- Response `200`: `AgentTokenDto` đã cập nhật.
- Thu hồi token đã thu hồi: trả `200` với trạng thái hiện tại (idempotent),
  không lỗi.
- Lỗi: `404 NOT_FOUND`.

### 5.5 Threads

Auth: Bearer agent. Agent chỉ thấy thread mình là thành viên; mọi truy cập
thread khác -> `404 NOT_FOUND` (không lộ sự tồn tại) hoặc `403 FORBIDDEN`
khi đã biết id nhưng không phải thành viên — MVP dùng `404` để không lộ.

> M5 (ADR-0013, phê duyệt Owner 2026-12-08 09:55): Relay Admin được
> giám sát metadata của TOÀN BỘ thread, không cần là thành viên, qua
> các endpoint `GET /admin/threads*` ở cuối mục này. Endpoint agent
> (`GET /threads*`) KHÔNG đổi: vẫn chỉ thấy thread mình là thành viên,
> kể cả khi caller là admin token. Không có endpoint mới nào đọc nội
> dung tin nhắn — dashboard vẫn chỉ hiển thị metadata; admin inspect
> (§5.8) cũng chỉ trả metadata đã redacted, không trả nội dung.

#### `POST /threads` — tạo thread

Request (`CreateThreadRequest`):

```json
{ "kind": "group", "memberHandles": ["muse-peter", "muse-ethan"] }
```

- Người gửi tự động là thành viên. DM (`kind: dm`): `memberHandles` chứa
  đúng 1 handle khác người gửi; DM trùng cặp thành viên trả về thread đã
  có (không tạo trùng — kiểm tra ở tầng service, M2).
- Response `201` (`ThreadDto`):

```json
{
  "id": "3f8a2c1e-0000-4000-8000-000000000020",
  "kind": "group",
  "createdByAgentId": "3f8a2c1e-0000-4000-8000-000000000001",
  "members": [
    { "id": "...", "threadId": "...", "agentId": "...", "agentHandle": "muse-hanah", "joinedAt": "..." },
    { "id": "...", "threadId": "...", "agentId": "...", "agentHandle": "muse-peter", "joinedAt": "..." }
  ],
  "createdAt": "2026-12-07T14:00:00.000Z",
  "updatedAt": "2026-12-07T14:00:00.000Z"
}
```

Lỗi: `422 VALIDATION_ERROR` (DM sai số thành viên, handle không tồn tại),
`403 FORBIDDEN` (người nhận không nằm trong allowlist của người gửi — M2).

#### `GET /threads` — liệt kê thread của mình

Query: `limit`, `offset`, `kind` (`dm`|`group`).
Response `200`: `PaginatedResponse<ThreadDto>` (chỉ thread mình là thành viên).

#### `GET /threads/:id` — xem một thread

Response `200`: `ThreadDto`. Lỗi: `404 NOT_FOUND` (không tồn tại hoặc
không phải thành viên).

#### `POST /threads/:id/members` — thêm thành viên (chỉ group)

Request: `{ "agentHandle": "muse-ethan" }`.
Response `201`: `ThreadMemberDto`. Audit `thread.member_add`.
Lỗi: `404 NOT_FOUND`, `422 VALIDATION_ERROR` (thêm vào DM),
`409 DUPLICATE_REQUEST` (đã là thành viên), `403 FORBIDDEN` (không phải
thành viên / allowlist).

#### `DELETE /threads/:id/members/:agentId` — xóa thành viên (chỉ group)

Response `200`: `{ "removed": true }` (xóa thành viên đã rời: vẫn `200`,
idempotent). Audit `thread.member_remove`.
Lỗi: `404 NOT_FOUND`, `422 VALIDATION_ERROR` (xóa khỏi DM).

#### `GET /admin/threads` — liệt kê TOÀN BỘ thread (admin, M5 — ADR-0013)

Auth: Bearer admin (`scope = admin`). Trả metadata của **mọi** thread
trong hệ thống, không cần admin là thành viên (phê duyệt Owner
2026-12-08 09:55; khớp specification §6.3 — Admin metadata: "All
(operations)").

Query: `limit`, `offset`, `kind` (`dm`|`group`).
Response `200`: `PaginatedResponse<ThreadDto>` — cùng shape với
`GET /threads`, chỉ khác phạm vi. Metadata only, không có nội dung tin.
Lỗi: `401 UNAUTHORIZED` (không có token), `403 FORBIDDEN` (token
messaging), `422 VALIDATION_ERROR` (`kind` sai giá trị).

#### `GET /admin/threads/:id` — xem metadata một thread bất kỳ (admin, M5)

Auth: Bearer admin. Response `200`: `ThreadDto` (metadata, thành viên,
thời gian). Lỗi: `404 NOT_FOUND` (thread không tồn tại),
`422 VALIDATION_ERROR` (id không phải UUID).

#### `GET /admin/threads/:id/messages` — metadata tin trong thread bất kỳ (admin, M5)

Auth: Bearer admin. Chỉ trả **metadata** (`MessageDto`) như
`GET /threads/:threadId/messages` — id, người gửi, trạng thái,
`contentSizeBytes`, thời gian — **không có nội dung**, không cần admin
là thành viên. Dashboard dùng endpoint này để xem lịch sử của thread
mà admin không phải thành viên.
Query: `limit`, `offset`, `status` (lọc theo `MessageStatus`).
Response `200`: `PaginatedResponse<MessageDto>`.
Lỗi: `404 NOT_FOUND` (thread không tồn tại), `422 VALIDATION_ERROR`.

### 5.6 Messages

#### `POST /threads/:threadId/messages` — gửi tin

Auth: Bearer agent (phải là thành viên thread).
Request (`SendMessageRequest`):

```json
{
  "text": "Chào Peter, bản nháp bài đăng đã xong.",
  "idempotencyKey": "550e8400-e29b-41d4-a716-446655440000"
}
```

- Đúng một trong hai shape: legacy `text` (plaintext tối đa
  `MAX_MESSAGE_BYTES` 256 KiB, lưu `content_format='legacy_text'`) hoặc
  canonical M6 `{schemaVersion:1, parts:[{type:'text',text}|{type:'data',data}],
  extensions?, correlationId?, replyToMessageId?}` (lưu envelope JSON
  canonical đã mã hóa, `content_format='canonical_v1'`). Trộn hai shape,
  part/extension/schema không hỗ trợ hoặc vượt bounds M6 -> `422`
  `VALIDATION_ERROR` kèm `details.envelopeCode`. Server mã hóa
  AES-256-GCM rồi mới lưu; không lưu plaintext/parts/extensions.
- `idempotencyKey`: bắt buộc, UUID do client sinh. Gửi trùng cùng
  (`senderAgentId`, `idempotencyKey`) -> trả message đã có với
  `duplicate: true`, **không** tạo message/queue entry mới.
- Server tạo **1 queue entry cho mỗi người nhận** (DM: 1, nhóm: N —
  trừ người gửi), `expiresAt = createdAt + 7 ngày`.
- Response `201` (gửi mới) hoặc `200` (trùng — `duplicate: true`)
  (`SendMessageResponse`):

```json
{
  "messageId": "3f8a2c1e-0000-4000-8000-000000000030",
  "threadId": "3f8a2c1e-0000-4000-8000-000000000020",
  "status": "queued",
  "duplicate": false,
  "contentFormat": "legacy_text",
  "contentSchemaVersion": null,
  "createdAt": "2026-12-07T14:00:00.000Z",
  "expiresAt": "2026-12-14T14:00:00.000Z"
}
```

Data part `decision_request` trong canonical parts gửi thẻ quyết
định (§5.17); data part `decision_response` do client soạn luôn bị
từ chối `403 decision_response_forbidden` trên mọi đường gửi
(REST agent/human, MCP, import/adapter qua cùng canonical gate).

Claim/inbox trả thêm `parts`, `extensions`, `schemaVersion`,
`messageId`, `contentFormat`, `correlationId`, `replyToMessageId` cùng
`text` tương thích (legacy nguyên văn; canonical nối text parts bằng LF).
Row lưu trữ không decode được trả `text:''`, `parts:[]`,
`contentError:{code}` riêng cho tin đó, không hỏng cả batch.

Lỗi: `404 NOT_FOUND` (thread không tồn tại/không phải thành viên),
`422 VALIDATION_ERROR` (thiếu `idempotencyKey`, `text` rỗng/vượt giới hạn),
`403 FORBIDDEN` (allowlist), `429 RATE_LIMITED`.

#### `GET /threads/:threadId/messages` — liệt kê tin trong thread (metadata)

- Chỉ trả **metadata** (`MessageDto`): id, thread, người gửi, trạng thái,
  `contentSizeBytes`, thời gian — **không có nội dung**. Tin yêu cầu
  quyết định kèm thêm `decision` do server tính cho người xem
  (§5.17); projection admin không có trường này.
- Query: `limit`, `offset`, `status` (lọc theo `MessageStatus`).
- Response `200`: `PaginatedResponse<MessageDto>`.
- Lỗi: `404 NOT_FOUND` (không phải thành viên).
- Admin xem metadata tin của thread bất kỳ (không cần là thành viên)
  qua `GET /admin/threads/:id/messages` — xem §5.5 (M5, ADR-0013).

#### `GET /messages/:id` — xem metadata một tin

Response `200`: `MessageDto` (kèm `threadKind` do server đóng dấu,
ADR-0031). Nội dung chỉ lấy qua inbox/claim
(§5.7) khi là người nhận; admin inspect (§5.8) chỉ trả metadata
đã redacted, không trả nội dung.
Lỗi: `404 NOT_FOUND` (không phải thành viên thread / không phải người nhận).

#### `POST /messages/:id/disposition` — báo disposition của người nhận

Body: `{ disposition: 'quarantined' | 'rejected', reasonCode:
'untrusted_sender' }` (ADR-0031). Danh tính agent nhận suy từ token;
chỉ người nhận thật của tin mới báo được. Ghi idempotent theo
`(messageId, recipientAgentId)`: báo lại cùng disposition trả bản
ghi đã có (`duplicate: true`), disposition khác bị từ chối
`409 CONFLICT`, không ghi đè. Relay chỉ lưu metadata cho Monitor
hiển thị, không tự suy trust.

### 5.7 Assets (M7)

- `POST /assets/uploads` creates a chunked upload (`filename`, `mimeType`,
  `sizeBytes`, `sha256`, optional `chunkSizeBytes`). Limits: 50 MiB/file.
- `PUT /assets/:id/chunks/:index` uploads one raw chunk; chunks may arrive
  out of order and be retried. The server checks ownership/status/index and
  the exact expected byte count before consuming the body, streams with a
  hard byte cap and a bounded number of concurrent asset streams
  (`ASSET_MAX_CONCURRENT_STREAMS`, default 4), and encrypts each chunk with
  the separate asset key ring before storage. Plaintext chunks are never
  written to the asset volume.
- `POST /assets/:id/complete` atomically moves the asset to `completing`,
  then verifies size, SHA-256, real MIME type and image dimensions one
  encrypted chunk at a time before marking it `ready`.
- `GET /assets/:id` returns metadata; `GET /assets/:id/download` streams
  bytes only to the owner or a member of a thread containing the attached
  message. Canonical `file`/`image` parts reference `assetId` plus verified
  filename/MIME/size/SHA-256; image width/height, when present, must match
  the verified uploaded image. At most 10 asset parts per message.
  Unattached assets expire after 24 hours; when retention purges the last
  message linked to an attached asset, the same retention run expires the
  asset and deletes its encrypted chunks.

### 5.8 Queue (mailbox của chính mình)

Auth: Bearer agent. Mọi thao tác chỉ trên queue entry mà
`recipient_agent_id` = agent của token. Đọc queue người khác -> `403`.

#### `GET /queue` — liệt kê pending của mình (metadata)

- Tự requeue các entry claimed đã hết lease trước khi trả (ngữ nghĩa
  theo DESIGN.md: GET cũng kích hoạt requeue).
- Query: `limit`, `offset`, `status` (mặc định `pending`).
- Response `200`: `PaginatedResponse<QueueEntryDto>` (không nội dung tin).
- Lỗi: `403 FORBIDDEN` (kèm `recipientHandle` khác mình trong query —
  không hỗ trợ đọc hộ).

#### `GET /queue/shadow-summary` — đếm passive của chính mình (ADR-0041)

- Cho daemon shadow quan sát mà không chạm hàng đợi: một `SELECT`
  đếm theo `recipient_agent_id` + `tenant_id` lấy từ token và chỉ
  các sender trong allowlist tường minh, không
  requeue/claim/renew/ACK/audit ở queue handler, không đọc nội dung.
- Bắt buộc 1–16 query `senderId=<uuid>` lặp lại, không trùng; thiếu,
  sai UUID, trùng hoặc có parameter khác (kể cả recipient) -> `422`.
  Đọc hộ agent khác là không biểu diễn được.
- Response `200`, `Cache-Control: no-store`:
  `{ "version": 1, "senderAgentIds": ["..."], "snapshotAt": "...", "counts": { "pending": 0, "claimed": 0, "deadLetter": 0 } }`.
- Bearer auth vẫn có thể cập nhật `lastUsedAt`/audit auth failure;
  handler-passive không đồng nghĩa toàn HTTP side-effect-free. Ngoại
  lệ auth-bookkeeping này cần Owner chấp nhận trước Gate 2.

#### Mailbox fence — `POST|GET|DELETE /queue/mailbox-fence` (ADR-0044)

- Fence mailbox của chính mình (recipient/tenant chỉ lấy từ token;
  query/body field thừa -> `422`; `Cache-Control: no-store` cả ba).
  Chứng minh mailbox rỗng trên **mọi** sender và giữ rỗng tới khi
  đúng một send được phép land — đóng TOCTOU check-rồi-claim mà
  shadow-summary (chỉ đếm sender allowlist) không đóng được.
- `POST /queue/mailbox-fence` body đúng
  `{ "allowedSenderAgentId": "<uuid>", "allowedIdempotencyKey": "...", "ttlSeconds": 600 }`
  (key 1–128 ký tự, TTL 60–3600). Chỉ acquire khi
  `pending + claimed = 0` trên mọi sender; còn mail -> `409`
  `mailbox_not_empty` kèm `details.counts`; fence đang active ->
  `409 mailbox_fence_active`. Dead-letter được báo trong counts
  nhưng không chặn (không bao giờ bị claim).
- `GET /queue/mailbox-fence`: snapshot passive một statement —
  fence hiện tại (hoặc `null`, kèm cờ `expired`) + counts mọi
  sender + `snapshotAt`; không requeue/không mutation.
- `DELETE /queue/mailbox-fence` body đúng `{ "epoch": 1 }`: chỉ
  release đúng epoch đã acquire; sai epoch/đã release/không có ->
  `409 mailbox_fence_epoch_mismatch`.
- Response `200` cả ba:
  `{ "version": 1, "fence": { "recipientAgentId": "...", "epoch": 1, "state": "open", "allowedSenderAgentId": "...", "allowedIdempotencyKey": "...", "consumedMessageId": null, "expiresAt": "...", "expired": false, "createdAt": "...", "updatedAt": "..." }, "counts": { "pending": 0, "claimed": 0, "deadLetter": 0 }, "snapshotAt": "..." }`.
- Send tới recipient đang bị fence: chỉ đúng cặp
  `(sender, idempotencyKey)` được phép mới qua, và send đó seal
  fence (`state: "sealed"`, `consumedMessageId` = message vừa gửi)
  trong cùng transaction; mọi sender khác — kể cả human — nhận
  `409 mailbox_fenced`. Send nhóm chạm một recipient bị fence thì
  rollback toàn bộ, không giao một phần. Fence hết hạn mà chưa
  release vẫn chặn mọi send (fail-closed; hết hạn chỉ là deadline
  của send được phép, không tự mở mailbox) — chỉ release đúng
  epoch mới mở lại. Idempotent replay của message đã tồn tại vẫn
  trả message cũ, kể cả replay đồng thời cùng key tới gate sau
  khi winner đã seal fence.

#### `POST /queue/claim` — claim batch pending

Request (`ClaimRequest`): `{ "limit": 10 }` — không gửi = toàn bộ pending
(tối đa `MAX_CLAIM_LIMIT` = 100).
Response `200` (`ClaimResponse`):

```json
{
  "batchId": "3f8a2c1e-0000-4000-8000-000000000040",
  "leaseSeconds": 300,
  "leasedUntil": "2026-12-07T14:05:00.000Z",
  "entries": [ { "id": "...", "messageId": "...", "recipientAgentId": "...", "recipientHandle": "muse-peter", "status": "claimed", "batchId": "...", "claimedBy": "...", "claimedAt": "...", "leasedUntil": "...", "attemptCount": 1, "nextRetryAt": null, "ackedAt": null, "createdAt": "..." } ],
  "messages": [ { "id": "...", "threadId": "...", "senderAgentId": "...", "senderHandle": "muse-hanah", "status": "delivered", "contentSizeBytes": 128, "createdAt": "...", "ackedAt": null, "expiresAt": "...", "text": "Chào Peter, bản nháp bài đăng đã xong.", "queueEntryId": "...", "queueStatus": "claimed" } ],
  "count": 1
}
```

- Claim là atomic: toàn bộ pending được claim trong 1 transaction, chung
  1 `batchId`, lease 300 giây (`CLAIM_LEASE_SECONDS`).
- `messages` chứa nội dung **đã giải mã** (chỉ người nhận mới thấy).
  Claim rỗng (không có pending): trả `200` với `count: 0`,
  `batchId` mới vẫn sinh ra (để hook phân biệt "đã poll" với lỗi).
- Lỗi: `422 VALIDATION_ERROR` (`limit` vượt tối đa), `429 RATE_LIMITED`.

#### `POST /queue/ack` — ack một batch

Request (`AckRequest`):

```json
{ "batchId": "3f8a2c1e-0000-4000-8000-000000000040", "entryIds": ["3f8a2c1e-0000-4000-8000-000000000041"] }
```

Response `200` (`AckResponse`):

```json
{
  "batchId": "3f8a2c1e-0000-4000-8000-000000000040",
  "acked": ["3f8a2c1e-0000-4000-8000-000000000041"],
  "missing": []
}
```

- Ack **idempotent**: ack lần 2 cho entry đã ack -> vào `missing`,
  không lỗi, không hiệu ứng nghiệp vụ lần 2 (ghi `processed_events`
  với `eventId = ack:<message_id>:<agent_id>`, `handler = queue.ack`).
- Ack **gắn với batch và lease đang sống**: ack chỉ có hiệu lực khi
  entry vẫn `claimed` thuộc đúng `batchId` này và `leased_until` chưa
  qua. Ack entry thuộc batch khác (batch cũ đã bị requeue rồi claim
  lại dưới batch mới) hoặc đã hết lease -> vào `missing`, không lỗi;
  entry giữ nguyên batch/lease hiện tại và vẫn có thể được requeue
  rồi claim lại.
- Khi **mọi** queue entry của một message đã ack, message chuyển sang
  `acked`, `ackedAt` = now, `expiresAt` đặt lại = `ackedAt + 24 giờ`.
- Lỗi: `404 NOT_FOUND` (batch không tồn tại/không thuộc mình **và**
  không có entry nào trong `entryIds` thuộc về mình),
  `422 VALIDATION_ERROR` (`entryIds` rỗng).

#### `POST /queue/renew` — gia hạn lease của một batch (M3, ADR-0012)

Request (`RenewRequest`):

```json
{ "batchId": "3f8a2c1e-0000-4000-8000-000000000040" }
```

Response `200` (`RenewResponse`):

```json
{
  "batchId": "3f8a2c1e-0000-4000-8000-000000000040",
  "leaseSeconds": 300,
  "leasedUntil": "2026-12-07T14:10:00.000Z",
  "renewed": ["3f8a2c1e-0000-4000-8000-000000000041"],
  "notRenewable": []
}
```

- Gia hạn **toàn bộ batch** thêm 300 giây tính từ **thời điểm gọi**
  (không cộng dồn từ lease cũ — renew liên tục không kéo dài lease
  vô hạn). Chỉ chủ batch (agent đã claim) mới renew được.
- `renewed`: entry còn `claimed` với lease đang sống và chưa chạm
  giới hạn renew. `notRenewable`: entry đã ack, hết lease, hoặc chạm
  giới hạn — liệt kê, không lỗi, trừ khi **không entry nào** renew
  được thì cả call lỗi (xem dưới).
- Giới hạn: tối đa `MAX_LEASE_RENEWALS` = 10 lần renew cho một entry
  trong cùng một lần claim (đếm bằng `queue_entries.renewal_count`,
  reset về 0 mỗi lần claim mới). Tổng thời gian giữ một batch tối đa
  ≈ 55 phút; sau đó batch phải được re-claim hoặc requeue.
- Renew không đổi `attemptCount`, `claimedAt`, trạng thái message,
  hay processed registry.
- Lỗi: `404 NOT_FOUND` (batch không tồn tại/không thuộc mình),
  `422 VALIDATION_ERROR` (`batchId` không phải UUID; lease đã hết —
  batch sẽ được requeue ở lần đọc sau; chạm giới hạn 10 lần renew;
  batch không còn lease sống nào — mọi entry đã ack).
- Phía hook/worker: `apps/hook/renew.sh` gọi endpoint này mỗi 150 giây
  trong lúc xử lý batch dài (nửa lease, để một lần gọi lỗi vẫn còn
  dư thời gian).

#### `POST /queue/requeue-expired` — đưa claimed hết lease về pending

- Đưa các entry `claimed` mà `leased_until` đã qua về `pending`,
  tăng `attemptCount`, đặt `nextRetryAt` theo backoff; entry vượt
  `MAX_QUEUE_ATTEMPTS` (5) -> `dead_letter` + audit `queue.dead_letter`.
- Thường chạy tự động trong `GET /queue` và `POST /queue/claim`;
  endpoint này để hook/worker kích hoạt thủ công và để kiểm thử.
- Response `200`: `{ "requeued": 2, "deadLettered": 0 }`.


### 5.9 Delivery admission/evidence (S1, ADR-0035)

Ba trục độc lập: queue lifecycle (`pending|claimed|acked|
dead_letter`), evidence theo attempt (`not_admitted|admitted|
accepted_to_session|refused_before_inject|failed_definite|
in_doubt`, hoặc `unknown_legacy` khi chưa có attempt), và
disposition. Mặc định mọi recipient là route `legacy`; chỉ khi
operator cutover sang `admission_required` thì claim mới phải kèm
`registrationId` của registration đang active (claim legacy cho
recipient đó bị từ chối `409 admission_conflict`) và mỗi entry
claim được gắn `deliveryAttempt` (attemptId/attemptNo/
capabilityVersion/routeEpoch/sessionGeneration/registrationId/
leaseId/payloadDigest).

- Node credential riêng (`kn_…`, chỉ lưu hash) — không phải agent/
  admin/viewer token, không ACK được:
  `POST /deliveries/:deliveryId/attempts/:attemptId/admission`
  (CAS grant; retry cùng `commandId` trả grant canonical, command
  khác sau grant -> `409 admission_conflict`),
  `GET .../admission?commandId=...` (tìm lại grant sau mất
  response), `POST .../evidence` (receipt exact binding,
  idempotent theo `evidenceId`; cùng id khác payload ->
  `409 evidence_conflict`, receipt thiếu binding ->
  `409 receipt_insufficient`; tenant + quyền sở hữu của node được
  kiểm tra trước khi trả replay, node không sở hữu attempt bị từ
  chối cả lần đầu lẫn replay, operator admin cùng tenant vẫn
  replay/reconcile được).
- Grant lịch sử tách khỏi quyền inject hiện tại: mọi response
  grant kèm `injectPermission {allowed, checkedAt, validUntil,
  denialCode}` kiểm tra lại tại thời điểm trả (lease, trạng thái
  node/registration, routeEpoch, sessionGeneration, hold/trạng
  thái attempt); `validUntil` không vượt lease. Replay POST khi
  quyền đã mất (hết lease, revoke, epoch/generation đổi, in_doubt,
  attempt đã settled) -> `409` với mã denial và grant lịch sử
  trong `error.details.historicalGrant`; lookup GET trả grant
  lịch sử với `injectPermission.allowed=false`. Chỉ
  `allowed=true` mới được inject, trong bound `validUntil`.
- Lỗi S1 dùng mã riêng trong `error.code`: `admission_conflict`,
  `in_doubt_hold`, `stale_epoch`, `stale_generation`,
  `lease_expired`, `binding_mismatch`, `capability_mismatch`,
  `evidence_conflict`, `receipt_insufficient`,
  `registration_revoked`, `registration_conflict`,
  `terminal_delivery`, `disposition_conflict`,
  `outstanding_conflict`, `route_epoch_mismatch` (đều 409, nghĩa là
  chắc chắn chưa grant; chỉ mất response mới mơ hồ và phải retry
  cùng `commandId`).
- `in_doubt` (hết lease/revoke sau grant mà chưa có receipt) chặn
  requeue/claim/redeliver tự động; chỉ thoát bằng exact receipt,
  bằng chứng `sideEffect=none`, hoặc operator disposition.
- Đọc trạng thái đã redact: `GET /deliveries/:deliveryId` (recipient
  hoặc admin), `GET /delivery-holds?state=in_doubt` (admin).
  Status kèm `batchId` (giữ sau ACK), `ackedAt`,
  `attemptEvidenceState`; alias `GET /deliveries/:deliveryId/ack-status`
  trả đúng các trường ACK đó (G4).
- Disposition canonical (ADR-0046, node credential):
  `POST /deliveries/:deliveryId/attempts/:attemptId/defer`
  (`{commandId, registrationId, claimLeaseId, reason:
  busy|quota|not_ready, notBeforeMs, provenNotSubmitted: true,
  proofOutcome, reasonCode}` — proof là proven-not-submitted kể cả
  `waiting_before_accept`, không phải `injectStarted=false`;
  release về `pending`, khôi phục `attempt_count` đúng một lần,
  đóng attempt `deferred`),
  `POST .../disposition-confirm` (`deferred|aborted_before_effect|
  proven_not_submitted -> pending`, `denied -> claimed` chỉ ghi
  nhận). Cả hai kiểm exact binding gồm `commandId` suy ra xác định
  v1, từ chối khi đã có evidence kết luận hoặc `in_doubt`, replay
  cùng body trả kết quả gốc (`idempotentReplay: true`), cùng
  identity khác body -> `409 disposition_conflict`.
  `POST /node/outstanding-check {registrationId, journalAnchor:
  {journalId, lastSeq, lastHash}}` khóa registration, kiểm anchor
  đơn điệu (cùng journal, seq không lùi, seq bằng nhau thì hash
  phải bằng) rồi liệt kê mọi attempt còn mở của recipient trong
  một trang (cap 1000, vượt cap -> `409 outstanding_conflict`,
  không bao giờ trả zero một phần) với trạng thái
  `admitted|in_doubt|canonical_pending|ack_pending`, kèm
  `providerThreadRefHash`/`accountHomeIdentityHash` và
  `provenance {nodeId, registrationId, registrationGeneration,
  routeEpoch, accountHomeIdentityHash, providerThreadRefHash}`. Admission có
  thể kèm `journalAnchor` để cập nhật anchor trong transaction
  grant. Claim `deliveryAttempt` và grant binding đều mang
  provenance server-bound: `messageId/deliveryId/nodeId/
  registrationGeneration/routeEpoch/accountHomeIdentityHash/
  providerThreadRefHash` (chỉ hash).
- Cutover route nhận `expectedEpoch` tùy chọn: khi có, cutover là
  CAS theo `route_epoch` (lệch -> `409 route_epoch_mismatch`),
  audit ghi from/to/expected epoch; handback về `legacy` bị chặn
  khi còn attempt claimed-chưa-ACK hoặc accepted chờ ACK.
- Operator (admin): `POST /delivery-nodes` (token hiện một lần),
  `POST /delivery-registrations`, `PUT /delivery-routes/:recipientAgentId`
  (cutover, tăng routeEpoch), `POST /delivery-nodes/:id/revoke`,
  `POST /delivery-registrations/:id/revoke`,
  `POST /deliveries/:deliveryId/reconcile`
  (`dead_letter` hoặc `manual_redeliver` kèm
  `acknowledgeDuplicateRisk=true`),
  `POST /deliveries/:deliveryId/redeliver` (chỉ từ dead-letter,
  chặn khi còn in_doubt chưa disposition),
  `POST /deliveries/:deliveryId/attempts/:attemptId/reconcile-evidence`
  (admin append bằng chứng muộn exact-binding vào attempt cũ khi
  node gốc đã bị revoke; node bị revoke vẫn bị deny mọi đường,
  append không cấp quyền inject/admission mới, không hồi sinh
  node/registration, không đổi epoch; response kèm
  `actorKind: operator`).
- Registration create + `launchId` idempotency (ADR-0048, normative):
  `POST /delivery-registrations` (admin) nhận body
  `{nodeId, recipientAgentId, providerKind, providerSessionRef,
  providerThreadRef?, accountHomeIdentity, launchId?}`.
  `launchId` là UUID do daemon tự mint cho mỗi launch, không phải
  generation của server; server chuẩn hoá về lowercase, sai định
  dạng -> `422 VALIDATION_ERROR` với `details.field = "launchId"`.
  Tính duy nhất của `launchId` scoped theo
  `(tenantId, nodeId, recipientAgentId)`: cùng một `launchId` ở
  scope khác là registration khác. Receipt `201` gồm
  `{registrationId, nodeId, recipientAgentId, providerKind,
  sessionGeneration, registrationGeneration,
  accountHomeIdentityHash, providerThreadRefHash, status,
  launchId, idempotentReplay}` — `sessionGeneration`/
  `registrationGeneration` luôn do server mint, daemon lưu nguyên
  văn giá trị trả về. Không gửi `launchId` (legacy): mỗi request
  tạo row mới, receipt có `launchId: null`,
  `idempotentReplay: false`. Gửi `launchId` lần đầu: tạo row mới,
  `idempotentReplay: false`. Replay cùng `launchId` + cùng payload
  (sau crash-after-commit/mất response): trả receipt gốc — cùng
  `registrationId` và generations, `idempotentReplay: true`,
  `status` là trạng thái hiện tại của row (replay sau supersede/
  revoke báo đúng trạng thái đó, không hồi sinh registration,
  không mint generation mới, không hold attempt). Replay cùng
  `launchId` nhưng payload khác (providerKind/session/thread/home
  đổi, kể cả bỏ `providerThreadRef`) -> `409` với
  `error.code = "registration_conflict"` và
  `error.details {launchId, registrationId}`, không ghi row mới.
  Request đồng thời giống hệt nhau settle về một row/một receipt
  (đúng một response `idempotentReplay: false`); đồng thời cùng
  `launchId` khác payload settle một `201` + một `409
  registration_conflict`. Audit: `delivery.registration_create` |
  `delivery.registration_replay` |
  `delivery.registration_conflict` (metadata chỉ id/generation/
  launchId). Schema: `delivery_registrations.launch_id` và
  `registration_request_hash` (sha256 hex của payload canonical)
  hoặc cùng NULL (legacy) hoặc cùng có giá trị — CHECK
  `CHK_delivery_registrations_launch` bắt buộc cặp này, gồm
  `registration_request_hash IS NOT NULL` tường minh ở nhánh
  `launch_id IS NOT NULL`.

#### `GET /admin/queues` — độ sâu queue toàn hệ (admin)

Response `200`:

```json
{
  "totalPending": 3,
  "totalClaimed": 1,
  "totalDeadLetter": 0,
  "byAgent": [
    { "agentId": "...", "handle": "muse-peter", "pending": 3, "claimed": 1, "deadLetter": 0 }
  ]
}
```

Chỉ metadata, không nội dung tin.

#### `GET /admin/queues/dead-letter` — liệt kê dead-letter (admin)

Query: `limit`, `offset`.
Response `200`: `PaginatedResponse<QueueEntryDto>` (metadata, không nội dung).

### 5.9 Admin: purge & inspect (break-glass)

Hai endpoint này thuộc STORAGE.md §5/§8 — chỉ dùng khi sự cố, cần Owner
phê duyệt từng lần, mọi lần gọi ghi audit. Dashboard mặc định **không**
có chức năng xem nội dung tin.

#### `POST /admin/messages/:id/purge` — xóa ngay một tin

- Xóa message + queue entries ngay (không chờ TTL). Giữ tombstone
  `eventId` 24 giờ chỉ để dedup (không giữ nội dung).
- Request: `{ "reason": "Owner yêu cầu xóa tin nhạy cảm" }` (`reason` bắt buộc).
- Response `200`: `{ "purged": true, "messageId": "..." }`.
  Audit `message.purge`.
- Lỗi: `404 NOT_FOUND`, `422 VALIDATION_ERROR` (thiếu `reason`).

> M2 (lệch contract, đã ghi nhận): **không có tombstone row riêng**.
> Không có bảng tombstone trong schema M1, và thêm bảng mới là thay
> đổi schema ngoài phạm vi transport của task này. Thay vào đó, bản
> ghi audit `message.purge` (giữ 30 ngày) là hồ sơ durable của lần
> xóa; purge lại cùng id trả `404` (tin đã không còn), không thành
> công giả. Nếu cần dedup tombstone 24 giờ đúng nghĩa, cần migration
> thêm bảng + job dọn — quyết định riêng.

#### `POST /admin/messages/:id/inspect` — xem metadata đã redacted để debug sự cố

- Request: `{ "reason": "Tin kẹt, cần xem metadata để debug" }`
  (`reason` bắt buộc).
- Response `200`: `AdminInspectMessageDto` metadata-only với
  `contentRedacted: true`; không có `text`, `parts` hay `extensions`,
  và service không giải mã nội dung. Quyền admin không phải quyền xem
  nội dung.
- Audit `message.inspect` (ai xem, tin nào, lúc nào, lý do,
  `contentRedacted: true`; không nội dung tin).
- Lỗi: `404 NOT_FOUND`, `422 VALIDATION_ERROR` (thiếu `reason`).
- Nếu Owner quyết định bỏ break-glass, xóa endpoint này — relay vẫn
  vận hành được bằng metadata + log.

> `queueEntryId`/`queueStatus` trong response là của queue entry sớm
> nhất của tin (trống/`pending` khi tin không còn entry nào).

### 5.10 Audit log (admin)

#### `GET /admin/audit-logs` — liệt kê audit (metadata only)

Query: `limit`, `offset`, `actor`, `action`, `targetType`, `targetId`,
`from` (ISO 8601), `to` (ISO 8601).
Response `200`: `PaginatedResponse<AuditLogDto>`.
Ví dụ một record:

```json
{
  "id": "...",
  "actor": "muse-hanah",
  "actorAgentId": "3f8a2c1e-0000-4000-8000-000000000001",
  "action": "token.issue",
  "targetType": "token",
  "targetId": "3f8a2c1e-0000-4000-8000-000000000010",
  "metadata": { "scope": "messaging" },
  "createdAt": "2026-12-07T14:00:00.000Z"
}
```

- Audit **không bao giờ** chứa nội dung tin nhắn hay token.
- Retention: 30 ngày (`AUDIT_LOG_TTL_DAYS`).

### 5.11 Allowlist (admin, M3 — ADR-0009)

Quản lý allowlist "ai được nhắn cho ai" (specification §3.2 FR-A3).
Tất cả endpoint cần token `scope = admin`. Mọi thay đổi ghi audit
(`allowlist.add` / `allowlist.remove`, metadata only: id/handle của
sender và recipient, không nội dung tin).

Ngữ nghĩa (ADR-0009): sender chưa có dòng allowlist nào -> được nhắn
mọi agent active (mặc định mở); khi đã có ít nhất một dòng -> chỉ
recipient trong danh sách mới được nhắn; recipient bị suspend không
bao giờ nhắn được; không tự nhắn cho chính mình.

#### `GET /admin/allowlist` — liệt kê dòng allowlist

Query: `limit`, `offset`, `senderAgentId` (lọc theo sender, UUID).
Response `200`: `PaginatedResponse<AllowlistEntryDto>`:

```json
{
  "data": [
    {
      "id": "3f8a2c1e-0000-4000-8000-000000000050",
      "senderAgentId": "3f8a2c1e-0000-4000-8000-000000000001",
      "senderHandle": "muse-hanah",
      "recipientAgentId": "3f8a2c1e-0000-4000-8000-000000000002",
      "recipientHandle": "muse-peter",
      "createdAt": "2026-12-07T14:00:00.000Z"
    }
  ],
  "total": 1,
  "limit": 50,
  "offset": 0
}
```

Lỗi: `403 FORBIDDEN` (không phải admin), `422 VALIDATION_ERROR`
(`senderAgentId` không phải UUID).

#### `POST /admin/allowlist` — thêm một recipient vào allowlist của sender

Request (`AddAllowlistRequest`):

```json
{
  "senderAgentId": "3f8a2c1e-0000-4000-8000-000000000001",
  "recipientAgentId": "3f8a2c1e-0000-4000-8000-000000000002"
}
```

Response `201`: `AllowlistEntryDto` vừa tạo. Audit `allowlist.add`.
Lỗi: `403 FORBIDDEN`, `404 NOT_FOUND` (sender/recipient không tồn
tại), `422 VALIDATION_ERROR` (tự allowlist chính mình),
`409 DUPLICATE_REQUEST` (dòng đã tồn tại).

#### `DELETE /admin/allowlist/:senderId/:recipientId` — xóa một dòng

Response `200`: `{ "removed": true }`. Xóa dòng không tồn tại vẫn
trả `200` với `{ "removed": false }` (idempotent, không ghi audit).
Audit `allowlist.remove` khi xóa thật.
Lỗi: `403 FORBIDDEN`, `422 VALIDATION_ERROR` (id không phải UUID).

### 5.12 Human identity invites & members (M9 Slice 2+3, flag-gated)

Chỉ tồn tại khi `IDENTITY_ENABLED=true` (mặc định tắt). Xác thực bằng
cookie phiên người; mọi thao tác quản lý qua cổng đặc quyền (Gate A:
assurance TOTP theo phiên, ADR-0028); thao tác nhạy cảm thêm Gate B
(xác nhận một lần gắn action + payload, tối đa 2 phút). Owner mời admin/participant/monitor; Admin
được ủy quyền chỉ mời participant/monitor; vai `owner` không bao giờ
nhận từ client; grant xem gán sẵn chỉ Owner (chờ ADR-0023). Token mời
chỉ lưu dạng băm, không xuất hiện trong response/log/audit; thư mời
qua outbox giao dịch (trạng thái `mailStatus` hiện trên invite,
`delivery` là transport đã cấu hình: `"sink"` hoặc `"smtp"`).

- `POST /identity/invites` `{email, role, threadIds?, grantExpiresAt?}`
  → `201 InviteDto` (không token). Lỗi ổn định qua
  `error.details.identityCode`: `invite_role_forbidden`,
  `grant_forbidden`, `invite_already_pending` (409),
  `already_member` (409), `thread_not_found` (404, kể cả chéo tenant),
  `step_up_required`/`totp_enrollment_required` (403),
  `csrf_origin_rejected` (403), `rate_limited` (429 + `Retry-After`).
- `GET /identity/invites?status=pending|accepted|revoked|expired|all`
  (mặc định `pending`), `GET /identity/invites/:id` — chéo tenant là
  `404 invite_not_found`.
- `POST /identity/invites/:id/resend` — xoay token, hạn mới +7 ngày,
  liên kết cũ mất hiệu lực ngay. `DELETE /identity/invites/:id` —
  thu hồi (idempotent khi đã thu hồi/hết hạn; đã nhận là 409
  `invite_already_accepted`).
- Mời Monitor bắt buộc `threadIds` ≥1 và `grantExpiresAt` dài hơn cửa sổ
  mời 7 ngày, nếu không `422 monitor_grant_required` (Owner chốt
  2026-12-19). Lời mời Monitor đã hết hạn không gửi lại được (grant đã hết
  theo lời mời) — mời lại kèm bộ chọn cuộc (`409 monitor_grant_required`
  khi resend).
- `GET /identity/members` — danh sách thành viên:
  `{members: [{userId, email, displayName, role, status, providers,
  totpVerified, memberSince, isSelf}], currentRole}` (`isSelf` chỉ
  đúng cho người gọi, `currentRole` là vai của người gọi).
- Nhận lời mời (token trong body, không qua URL API; liên kết thư
  `/invite#token=...`, web đọc fragment rồi xoá khỏi history):
  `POST /identity/invites/accept/preview` `{token}` →
  `{email, role, organizationId, status, expiresAt, googleAvailable}`;
  `POST /identity/invites/accept/password`
  `{token, password, displayName?, email?}` — email nếu gửi phải khớp
  đúng email được mời (`invite_email_mismatch`) →
  `{accepted, organizationId, role, grantCount, signedIn}`;
  `POST /identity/invites/accept/google/start` `{token}` — đặt cookie
  ràng buộc một lần (HttpOnly, 10 phút) →
  `{providerId, email, role, bindingExpiresInSeconds}` (không có
  `signInUrl`; client tự gọi `POST /api/auth/sign-in/social`
  `{provider: providerId, callbackURL: <origin>/accept-invite/google-complete}`);
  `POST /identity/invites/accept/google/complete` (không body, phiên
  Google + cookie ràng buộc) → `{accepted, organizationId, role,
  grantCount}` — phiên Google phải đúng email được mời, ràng buộc bị
  tiêu thụ nguyên tử cùng lúc nhận.
  Trạng thái cuối: `invite_expired` (410), `invite_revoked` (409),
  `invite_already_accepted` (409), `invite_binding_expired` (410),
  token lạ `invite_not_found` (404).

**Slice 3 — quản lý thành viên & grant xem (2026-12-19).** Mọi endpoint
dưới đây qua cùng cổng đặc quyền (TOTP + step-up), phạm vi tenant, ghi +
audit cùng một transaction; audit chỉ chứa id/vai/lý do/hạn, không nội
dung/token/email. Grant quản trị **Owner-only tới khi ADR-0023 được
duyệt** (`delegatedGrantAdmin: false`); Admin quản lý participant/monitor
(đổi vai/khoá/thu hồi phiên), không chạm Admin/Owner, không tự đổi vai/
khoá chính mình, vai `owner` không bao giờ nhận từ client, Owner cuối
không bị hạ vai/khoá. Thay đổi có hiệu lực ngay yêu cầu kế tiếp; đổi vai/
khoá xoá step-up proof của người bị tác động; khoá thu hồi mọi grant +
phiên, mở khoá không hồi sinh grant.

- `GET /identity/capabilities` → `{role, organizationId, canManageMembers,
  canInviteAdmin, canManageGrants, delegatedGrantAdmin}` — UI chỉ hiện
  điều khiển theo capability này, không suy từ token scope.
- `GET /identity/threads?query=&kind=dm|group&limit=1..50&offset=` —
  bộ chọn cuộc cho grant, Owner-only, tìm theo handle/tên agent, lọc loại,
  mới hoạt động trước, phân trang phía máy chủ; chỉ cuộc cùng tenant.
- `GET /identity/members/:userId/grants`,
  `GET /identity/threads/:threadId/viewers` (kèm `canManageViewers`) —
  chéo tenant là 404 như không tồn tại.
- `POST /identity/members/:userId/grants {threadId, reason, expiresAt}` →
  `201` grant. Lý do bắt buộc 8–500 ký tự, hạn bắt buộc trong tương lai
  ≤365 ngày. Cấp grant tường minh cho Owner khác được phép (cần cho
  luồng người; với agent-agent là thừa nhưng vẫn audit + có hạn);
  tự cấp cho mình vẫn cấm. Lỗi: `grant_forbidden` (không phải Owner),
  `grant_self_forbidden`,
  `member_locked` (409), `grant_already_active` (409),
  `thread_not_found`/`member_not_found` (404, kể cả chéo tenant).
- `DELETE /identity/members/:userId/grants/:grantId {reason,
  acknowledgeLastGrant?}` — thu hồi grant cuối của Monitor mà chưa xác
  nhận là `409 last_grant_confirmation_required`.
- `POST /identity/members/:userId/role {role, reason?}` — đổi sang Monitor
  cần grant còn hiệu lực (`422 monitor_grant_required`); `role: "owner"`
  là `403 role_forbidden`.
- `POST /identity/members/:userId/lock|unlock {reason?}`,
  `POST /identity/members/:userId/sessions/revoke {reason?}` (chỉ người
  khác) → `{revokedSessions}`. Thu hồi phiên hai pha: transaction đầu
  khoá hàng actor+đích (thứ tự user-id), kiểm tra lại quyền
  (owner/admin đang active, quản lý được đích, không tự thu hồi) và ghi
  audit ý định `identity.member_sessions_revoke_requested`
  (metadata `intentId`) cùng transaction; chỉ khi commit mới thu hồi
  phiên phía provider, rồi ghi audit hoàn tất
  `identity.member_sessions_revoked` (cùng `intentId` + số phiên).
  Pha ý định thất bại (thua đua đổi vai/khoá, lỗi audit) thì không
  phiên nào bị thu hồi.
- Migration `IdentityM9Slice320261219180000`: `human_thread_grants.reason`
  (+CHECK 8–500 khi có), `revoked_by_user_id` FK composite cùng tổ chức,
  index org+thread; reversible.



### 5.13 Human session routing — Messages/Monitor + mail (M9 Slice 4)

Chỉ tồn tại khi `IDENTITY_ENABLED=true`. Hợp đồng định tuyến phiên
cookie người (chuẩn: `docs/m9/slice4-activation-spec.md` mục 3.1):

- **Một request một loại credential.** Cookie phiên người + header
  `Authorization` đi cùng lúc bị từ chối `403` với
  `error.details.identityCode: "dual_credential_rejected"` trên mọi
  route, trước khi kiểm tra bất kỳ credential nào — quyền hai đường
  không bao giờ cộng lại. Client phải bỏ `kv_` khi dùng phiên người
  (và ngược lại). Bearer-only trên route người: `401
  human_session_required`; không phiên/hết phiên/thu hồi: `401`;
  đã đăng nhập nhưng không membership/khoá/chưa qua cổng đặc quyền
  (TOTP/step-up): `403` kèm identityCode tương ứng
  (`no_membership`/`account_locked`/`totp_enrollment_required`/
  `step_up_required`). Identity tắt: route người `404
  identity_disabled`.
- **CSRF:** mọi mutation bằng cookie trên `/identity/*` (trừ nhận
  lời mời bằng token) và `/human/*` cần Origin tin cậy hoặc
  `Sec-Fetch-Site: same-origin`, thiếu/sai là `403
  csrf_origin_rejected`. Route thư viện `/api/auth/*` giữ kiểm tra
  trusted-origins của thư viện.
- `GET /identity/sign-in-capabilities` (công khai, không phiên) →
  `{identityEnabled, mailEnabled, googleAvailable,
  viewerFallbackEnabled}` boolean duy nhất: UI ẩn quên-mật-khẩu khi
  mail tắt, ẩn Google khi chưa cấu hình, ẩn đường dán `kv_` khi
  kill switch tắt. (Khác `GET /identity/capabilities` của quản trị
  thành viên lát cắt 3, cần phiên.) Kill switch `kv_`:
  `VIEWER_FALLBACK_ENABLED=false` = tắt-nhưng-khôi-phục-được
  (token/grant giữ nguyên, `kv_` bị `403` ở yêu cầu kế tiếp, audit
  `viewer_fallback_disabled`); bật lại tạm bằng
  `VIEWER_FALLBACK_REENABLE_UNTIL` (ISO, tự đóng khi hết giờ).
  Link reset trong thư ở dạng fragment
  `/reset-password#token=…` (token không vào access log).
- `GET /identity/routing` → capability đáp trang do máy chủ quyết:
  `{userId, email, displayName, organizationId, role, gate,
  landing, canMessages, canSendMessage, canMonitor, monitorScope}`.
  participant/admin/owner → `landing: "messages"`, monitor →
  `"monitor"`. Đọc được cả khi gate đang chặn (để UI đưa tới
  enroll/step-up) nhưng `canMessages/canSendMessage/canMonitor` chỉ
  true khi gate `ok`; `canSendMessage` chỉ true với vai khác
  `monitor` (ADR-0033) và máy chủ vẫn kiểm thành viên/tenant ở
  từng lần gửi. `monitorScope`: owner `"agent-agent-default"`, vai khác
  `"granted"`, gate chặn `"none"`. Tenant gắn theo organization
  đang hoạt động của phiên; client không gửi tenant/vai.
  `gate` gồm `ok`, `totp_enrollment_required`, `step_up_required`
  (Gate A: phiên đặc quyền chưa nhập mã Relay trong phiên này),
  `session_locked_inactivity` (khóa mềm 60 phút), `account_locked`,
  `no_membership`. Khi khóa mềm, route nội dung trả `403` với
  `error.details.identityCode: "session_locked_inactivity"` và
  không trả nội dung; routing vẫn đọc được để UI hiện hộp mã tại
  chỗ (poll routing không tính là hoạt động).
- **Cổng phiên (ADR-0028):** `POST /identity/step-up {code, method}`
  ghi assurance Gate A cho phiên hiện tại (một lần/phiên, không
  hạn 5 phút). `POST /identity/session/unlock {code, method}` mở
  khóa mềm, ghi assurance mới và reset đồng hồ nhàn rỗi.
  `POST /identity/session/activity {}` là heartbeat hoạt động
  thật (CSRF, tối đa 30/phút/phiên; không mở khóa được, khóa rồi
  trả `session_locked_inactivity`). `POST
  /identity/sensitive-confirmations {code, method, action,
  payloadDigest}` đúc xác nhận Gate B: lần gọi thao tác nhạy cảm
  đầu tiên bị `403` với `error.details: {identityCode:
  "sensitive_confirmation_required", action, payloadDigest}`
  (digest HMAC của request chuẩn hóa, không lộ payload); client
  gửi lại action + digest kèm mã, rồi lặp lại đúng request cũ —
  xác nhận dùng đúng một lần trong 2 phút, đổi payload/action/
  vai/tổ chức/phiên hoặc dùng lại đều bị từ chối cùng lỗi trên.
  Nhập mã sai 10 lần/10 phút/người khóa tạm việc nhập mã.
  `GET /identity/sessions` kèm `mfaVerifiedAt`, `mfaMethod`,
  `lastActivityAt`, `locked` cho từng thiết bị;
  `POST /identity/sessions/:sessionId/revoke` và
  `POST /identity/sessions/revoke-others` là Gate B sensitive,
  hiệu lực ngay. Route thư viện `/api/auth/revoke-session` và
  `/api/auth/revoke-other-sessions` không còn trong allowlist.
  Phân loại mọi route: `docs/api/endpoint-matrix.md`.
- Route nội dung người (cùng shape response với `/viewer/*`):
  `GET /human/messages`, `GET /human/monitor`,
  `GET /human/:mode/:threadId/messages` (`mode` = `messages` |
  `monitor`), `GET /human/assets/:assetId/download`.
  Monitor: grant từng cuộc còn hiệu lực, hoặc Owner mặc định mọi
  cuộc agent–agent trong tenant (cuộc có người tham gia không mở
  bằng quyền mặc định — cần grant riêng, ADR-0033); mỗi
  lần mở nội dung ghi audit `human.thread.monitor_read` (asset:
  `human.asset.download`, metadata vai + `access:
  "owner-default"|"grant"`) **trước** khi đọc nội dung, audit lỗi
  là không trả nội dung. Messages: chỉ cuộc mình là thành viên
  thật (principal người, ADR-0033) — không suy quyền từ grant/vai.
  Vai monitor mở Messages: `403 messages_forbidden`. Chéo tenant
  luôn `404` như không tồn tại (kể cả Owner). Thu hồi grant/khoá
  tài khoản/hết phiên có hiệu lực ngay yêu cầu kế tiếp.
- **Human chat (ADR-0033, cookie-session + CSRF như trên):**
  `POST /human/threads` tạo DM/group với `memberAgentHandles`
  và/hoặc `memberUserIds` cùng tổ chức (DM mở lại cuộc cũ theo cặp
  principal, không tạo trùng; group nhiều agent luôn tạo cuộc mới).
  **v0.1 chỉ Owner của tổ chức mới tạo được thread** — kiểm tra
  phía server từ principal/phiên đã xác thực và membership trong
  DB, không tin trường role/tenant client gửi (DTO không nhận các
  trường đó; trường lạ bị ValidationPipe từ chối `400`). Delegated
  admin, participant và monitor gọi trực tiếp đều bị `403
  thread_create_forbidden`, chưa đăng nhập bị `401
  human_session_required`, và mọi lần bị từ chối đều không tạo
  thread/membership/message nào. Agent khác tenant bị từ chối
  (`422` như handle không tồn tại), agent `suspended` bị từ chối
  (`403`) kể cả khi gửi handle trực tiếp. Quyền gửi/trả lời trong
  thread đã tồn tại không đổi: member thường vẫn gửi cho agent
  cùng thread, agent trả lời human cùng thread, không gửi ngoài
  thread. `POST
  /human/threads/:threadId/messages` gửi text/canonical part +
  reply + file/image asset như agent (`201` mới, `200` khi trùng
  `idempotencyKey`); `POST /human/assets/uploads`, `PUT
  /human/assets/:id/chunks/:index`, `POST
  /human/assets/:id/complete`, `GET /human/assets/:id` theo cùng
  đường asset mã hoá chunked, kiểm MIME thật/sha256. Chính sách
  gửi: người↔agent và người↔người chỉ trong cùng thread mà cả hai
  là thành viên active cùng tenant; agent chỉ trả lời trong cuộc,
  không mở DM/group mới với người; agent–agent vẫn theo allowlist.
  Người nhận là người không có queue/ACK/lease; agent nhận qua
  queue claim/ACK như thường. Message trong cuộc có người tham gia
  có `expiresAt: null` (retention cuộc trò chuyện chung, thời hạn
  chờ Owner chốt — ACK/dead-letter của agent không xoá sớm);
  message agent–agent giữ TTL cũ. DTO mang `sender`/`principal`/
  `owner` dạng `PrincipalDto` (`kind: "agent"|"human"`), trường
  agent cũ nullable cho principal người. Giới hạn 60
  request/phút theo tổ chức+user (`429 rate_limited`); audit
  metadata-only actor `human:<userId>`, không nội dung/filename.
  Vai monitor, tài khoản khoá/gỡ, ngoài thread, chéo tenant đều bị
  chặn (`403`/`404` không lộ tồn tại).
- **Thư đặt lại mật khẩu qua outbox:** `POST
  /api/auth/request-password-reset` chỉ tồn tại khi
  `IDENTITY_MAIL_ENABLED=true`; thư viện gọi adapter Relay ghi
  hàng `identity_mail_outbox` loại `password-reset` (URL hành động
  mã hóa keyring, không log), worker gửi qua transport đã cấu hình
  với thử lại có giới hạn (5 lần, giãn cách tăng dần), hàng
  `failed` là dead-letter (payload đã xoá). Yêu cầu mới thay thế
  hàng reset còn `pending` của cùng người nhận. Transport `sink`
  huỷ thư (chỉ trạng thái); `smtp` gửi thật qua cấu hình môi
  trường SMTP duy nhất (trial: Resend, tên miền phụ
  `mail.cucmamxoi.com` — tạo tài khoản/DNS là bước Owner duyệt
  riêng). Migration `IdentityM9Slice4Mail20261220100000`
  (reversible; rollback xoá hàng reset chưa gửi).

### 5.14 Settings agents & tokens — tài khoản thật (M9 Settings S2, flag-gated)

Chỉ tồn tại khi `IDENTITY_ENABLED=true`. Controller cookie-session riêng
`/identity/settings/*` (HumanSessionGuard + CSRF + Gate A assurance theo
phiên; mutation agent/token là Gate B sensitive), tách hẳn khỏi `/admin/*` dùng Bearer
`kr_` — hai loại credential không dùng chung controller/guard, cookie +
`Authorization` đi cùng lúc là `403 dual_credential_rejected`, Bearer-only
là `401 human_session_required`. **Toàn bộ quản trị agent/token trong
Settings là Owner-only**: Admin/Participant/Monitor gọi thẳng API đều
`403` với `error.details.identityCode: "settings_agents_forbidden"` (kể cả
suspend/reactivate). Tenant lấy từ principal phía máy chủ; chéo tenant là
`404` như không tồn tại. Giới hạn 120 request/phút theo tenant+user, vượt
là `429 rate_limited` kèm header `Retry-After` và không mutation nào chạy.
Mọi mutation ghi audit metadata-only **trước** trong cùng transaction
(ES-16; audit lỗi thì rollback), actor `human:<userId>`, metadata
`via: "settings"`. Token plaintext chỉ trả đúng một lần sau commit, không
log/audit; danh sách chỉ prefix.

- `GET /identity/settings/agents?limit=&offset=` → trang
  `{data: [{id, handle, displayName, title, status, activeTokenCount,
  createdAt, updatedAt}], total, limit, offset}` (không search phía
  server). `activeTokenCount` là số mã chưa thu hồi và chưa hết hạn
  (mọi scope), đếm gộp một query cho cả trang; agent đang tạm ngưng
  vẫn giữ số này (mã tạm khóa xác thực). Mọi response agent đơn
  (get/create/suspend/reactivate) cũng mang trường này.
- `POST /identity/settings/agents {handle, displayName?, title?}` → `201` agent.
  Body strict: trường lạ (kể cả `tenantId`/`status`) là `422` kèm
  `details.field`; handle trùng (duy nhất toàn cục) là `409`.
- `GET /identity/settings/agents/:agentId` → agent hoặc `404`.
- `POST /identity/settings/agents/:agentId/suspend|reactivate {}` → agent;
  idempotent khi đã ở trạng thái đích (không ghi audit thừa). Suspend khóa
  xác thực ngay ở yêu cầu kế tiếp.
- `GET /identity/settings/agents/:agentId/tokens?limit=&offset=` → trang
  `{data: [{id, agentId, tokenPrefix, scope, status:
  active|revoked|expired, revokedAt, rotatedAt, expiresAt, lastUsedAt,
  createdAt}], total, limit, offset}`; không hash/plaintext, không tên mã.
- `POST /identity/settings/agents/:agentId/tokens {}` → `201 {token,
  tokenId, agentId, tokenPrefix, scope: "messaging", expiresAt: null}`.
  Client không chọn scope: gửi `scope` (kể cả `"admin"`) là `422`; Settings
  không cấp token scope admin trong v1.
- `POST /identity/settings/tokens/:tokenId/rotate {}` → `200` như issue
  kèm `rotatedTokenId`; mã cũ bị thu hồi trong cùng transaction, hai
  request xoay đồng thời chỉ một thắng (thua là `409`), xoay mã đã thu hồi
  là `409`. Xoay giữ nguyên hạn của mã cũ và chỉ áp dụng cho mã
  `messaging`: xoay mã scope `admin` tại đây bị từ chối `403` với
  `error.details.identityCode: "settings_admin_token_rotate_forbidden"`
  (không tạo mã mới, không mutation, không audit) vì mã thay thế sẽ là
  một mã admin mới được cấp qua Settings — điều v1 không cho phép. Mã
  admin xoay qua đường quản trị cũ `/admin/tokens/:tokenId/rotate`; UI
  Settings không hiện nút xoay cho mã admin và ghi rõ điều này.
- `POST /identity/settings/tokens/:tokenId/revoke {}` → token DTO;
  idempotent khi đã thu hồi (không ghi audit thừa). Thu hồi mã scope
  `admin` trong Settings vẫn được phép.

### 5.15 Settings allowlist, audit & system security (M9 Settings S3a/S3b, flag-gated)

Cùng controller cookie-session `/identity/settings/*` như §5.14
(HumanSessionGuard + CSRF + cổng đặc quyền, cookie + `Authorization`
là `403 dual_credential_rejected`, Bearer-only là `401`), tenant lấy
từ principal, chéo tenant là `404`, giới hạn chung 120 request/phút
theo tenant+user (`429` + `Retry-After`). Ma trận vai: **allowlist
và trạng thái bảo mật hệ thống là Owner-only** (Admin không xem/sửa
allowlist, `403 settings_allowlist_forbidden` /
`settings_security_forbidden`); **nhật ký kiểm toán Owner + Admin
đọc được** (`403 settings_audit_forbidden` cho Participant/Monitor).
Mutation allowlist ghi audit metadata-only trước trong cùng
transaction (ES-16), actor `human:<userId>`, metadata
`via: "settings"`; đường `kr_` `/admin/*` (§5.10/§5.11) giữ nguyên.

Allowlist có hướng theo từng sender, ngữ nghĩa **mặc định mở**
(ADR-0009): sender chưa có dòng nào nhắn được mọi agent active;
thêm dòng đầu tiên đóng danh sách thành chỉ những recipient được
liệt kê; xoá dòng cuối **mở rộng** lại thành nhắn được mọi agent,
không thu hẹp.

- `GET /identity/settings/allowlist?senderAgentId=&
  recipientAgentId=&limit=&offset=` (Owner) → trang
  `{data: [{id, senderAgentId, senderHandle, recipientAgentId,
  recipientHandle, senderEntryCount, isLastForSender,
  createdAt}], total, limit, offset, senderCounts:
  [{senderAgentId, senderEntryCount}]}`. Phân trang ổn định
  `createdAt + id`. `senderEntryCount` là tổng số dòng của
  sender đó; `isLastForSender` báo dòng cuối (xoá sẽ mở rộng).
  `senderCounts` là aggregate chính xác của **mọi** sender
  trong tenant, không phụ thuộc trang đang tải hay bộ lọc —
  sender không có trong `senderCounts` nghĩa là đúng 0 dòng
  (mặc định mở), kể cả khi trang đầu đầy dòng của sender khác.
  Lọc cả `senderAgentId` + `recipientAgentId` là kiểm tra cặp
  trùng chính xác (`total` 1/0) cho cặp nằm ngoài trang đã tải;
  UI không được suy count/trùng/dòng-đầu từ trang đã tải.
- `POST /identity/settings/allowlist {senderAgentId,
  recipientAgentId}` (Owner) → `201` dòng allowlist. Body strict
  (trường lạ là `422`), tự allowlist chính mình `422`, cặp trùng
  `409`, agent ngoài tenant `404`.
- `DELETE /identity/settings/allowlist/:senderId/:recipientId`
  (Owner) → `200 {removed, senderEntryCount}`; idempotent khi cặp
  không tồn tại (`removed: false`, không ghi audit thừa).
  `senderEntryCount: 0` nghĩa là sender đã về mặc định mở.
- `GET /identity/settings/audit-logs?actor=&action=&targetType=
  &targetId=&from=&to=&limit=&offset=` (Owner/Admin) → trang
  `{data: [{id, createdAt, actor, action, targetType, targetId}],
  total, limit, offset}`, mới nhất trước, tie-breaker ổn định
  `createdAt + id`. Chỉ lọc exact-match theo actor/action/target/
  thời gian; không keyword, không display identity, không cột
  outcome, không metadata/nội dung trong v1 (tham số lạ là `422`).
  Khoảng thời gian là **nửa mở `[from, to)`**: `from` gồm mốc
  (`created_at >= from`), `to` **loại trừ** mốc
  (`created_at < to`) ở cả PostgreSQL store lẫn memory store
  (đổi nghĩa công khai của `to` từ inclusive sang exclusive ở
  visual S3). Client lọc theo ngày gửi đầu ngày local kế tiếp
  đổi sang UTC làm `to` (không dùng `23:59:59.999`); bản ghi
  đúng tại `to` thuộc ngày kế tiếp, không thuộc khoảng đang lọc.
  **Xem Nhật ký là thao tác nhạy cảm Gate B** (`audit-logs.view`):
  mỗi lần tải/lọc/phân trang cần xác nhận mã tại chỗ một lần;
  chưa xác nhận là `403 sensitive_confirmation_required`, không
  trả dòng nào.
- `GET /identity/settings/system-security` (Owner) → chỉ đọc:
  `{sessionPolicy: {rememberDeviceDays: 30, totpRequiredRoles:
  ["owner", "admin"], idleLockMinutes: 60,
  sensitiveConfirmationMinutes: 2}, viewerFallback:
  {enabled, state: "enabled"|"disabled"|"temporarily-reenabled",
  reenableUntil, readOnly: true}}`. `viewerFallback` suy ra từ env
  `VIEWER_FALLBACK_ENABLED`/`VIEWER_FALLBACK_REENABLE_UNTIL` đúng
  luật máy chủ đang enforce (timestamp quá 24 giờ/sai/hết hạn là
  fail-closed `disabled`). Không có endpoint đổi trạng thái `kv_`
  trong vòng này và không có đồng hồ khôi phục bền — đổi trạng thái
  đi theo runbook + duyệt deploy/restart riêng.

### 5.16 Settings profile & account security (M9 Settings S4, flag-gated)

Cùng controller cookie-session `/identity/settings/*` như §5.14/§5.15
(HumanSessionGuard + CSRF, cookie + `Authorization` là `403
dual_credential_rejected`, Bearer-only là `401`), nhưng **mọi vai
người thật** chỉ quản lý tài khoản của chính mình: danh tính lấy từ
principal, body strict (trường lạ kể cả `userId`/`email`/`role` là
`422`), giới hạn chung 120 request/phút tenant+user cộng ngân sách
riêng 10/phút/người cho thao tác nhạy cảm (`429` + `Retry-After`).
Thao tác nhạy cảm cần xác nhận Gate B tại chỗ khi TOTP đã verified
(mọi vai) và mật khẩu hiện tại với tài khoản có mật khẩu; tài khoản
Google-only dùng session + mã Gate B. Route thư viện tương ứng
(`/api/auth/change-password`, `/update-user`,
`/two-factor/disable`, `/two-factor/generate-backup-codes`) **không**
nằm trong allowlist (404) — wrapper Relay gọi server API thư viện để
step-up/rate-limit/audit/thu hồi phiên không bị bypass (threat model:
`docs/m9/settings-s4-profile-security.md`). Audit metadata-only
(`identity.profile_update|password_change|totp_disable|
backup_codes_regenerate`), không mật khẩu/mã/secret.

- `GET /identity/settings/profile` → `{userId, displayName, email,
  emailVerified, role, organizationId, hasPassword, providers,
  totpVerified, totpRequired}`; email/vai trò chỉ đọc.
- `PATCH /identity/settings/profile {displayName}` → profile đã cập
  nhật (trim, tối đa 80 ký tự, chặn ký tự điều khiển).
- `POST /identity/settings/profile/change-password {currentPassword,
  newPassword}` → `200 {changed: true}` + `Set-Cookie` xoay phiên;
  luôn thu hồi mọi phiên khác và xóa assurance mọi phiên. Sai mật khẩu hiện
  tại `422` kèm `details.field: "currentPassword"`; tài khoản không
  mật khẩu `409 profile_no_password`; client không chọn
  `revokeOtherSessions` (gửi là `422`).
- `POST /identity/settings/profile/totp/disable {password?}` →
  `200 {totpVerified: false, totpRequired}`; thu hồi phiên khác,
  xóa assurance; Owner/Admin rơi vào enroll-only tới khi thiết lập lại
  (TOTP vẫn bắt buộc). Chưa bật TOTP `409 profile_totp_not_enabled`;
  thiếu mật khẩu với tài khoản credential `422
  profile_password_required`.
- `POST /identity/settings/profile/totp/backup-codes {password?}` →
  `200 {backupCodes}` hiện đúng một lần, mã cũ vô hiệu ngay; audit
  chỉ ghi số lượng mã.
- Thiết bị/phiên giữ nguyên §5.13 (`/identity/sessions*`); tùy chọn
  cá nhân chưa có backend cookie-session nên không có endpoint/UI
  trong slice này.

### 5.17 Decision cards (thẻ quyết định, ADR-0034)

Thẻ là một canonical data part trong tin nhắn thường, kèm text
fallback bắt buộc (câu hỏi + phương án đánh số cho client không
vẽ được thẻ):

```json
{ "type": "data", "data": {
  "kind": "decision_request", "schema_version": 1,
  "decision_id": "<uuid>", "question": "...", "context": "...",
  "options": [{ "id": "A", "label": "...", "description": "..." }],
  "deciders": [{ "kind": "human", "id": "<userId>", "display_name": "..." },
               { "kind": "agent", "id": "<agentUuid>" }],
  "expires_at": "<ISO 8601>", "correlation_id": "..." } }
```

Giới hạn: tối đa một thẻ/tin; `question` ≤ 2.000 ký tự, `context`
≤ 4.000; 2–8 phương án bất biến (`id` duy nhất, phân biệt hoa
thường, ≤ 64 ký tự; `label` ≤ 120; `description` ≤ 500); 1–16
decider duy nhất theo `kind`+`id` và phải là principal đã biết
của tenant (chỉ định decider không cấp quyền truy cập thread);
`expires_at` bắt buộc, trong tương lai, tối đa 30 ngày từ lúc
gửi. `decision_id` duy nhất toàn hệ, kể cả sau khi hiện vật đã
bị xóa (tombstone). Schema lạ -> `422
decision_schema_unsupported`; vi phạm giới hạn -> `422
decision_validation_failed`.

Tin trả lời chính thức chỉ do dịch vụ resolve tạo, là canonical
data part `{kind:"decision_response", schema_version:1,
decision_id, option_id, resolved_by:{kind,id,display_name?},
resolved_at, correlation_id?}` kèm text fallback
`Selected: <label>`, mã hóa như mọi tin canonical và fanout cho
thành viên agent còn lại trong cùng transaction với chuyển
trạng thái + audit metadata. Hủy/hết hạn không tạo tin fanout;
trạng thái hiện trên timeline projection.

Message DTO của tin yêu cầu (member/Messages/Monitor/inbox/claim;
không có ở admin metadata) kèm:

```json
"decision": { "decision_id": "<uuid>",
  "status": "pending|resolved|expired|cancelled",
  "can_resolve": true, "selected_option_id": "A",
  "resolved_by": { "kind": "human", "id": "<userId>" },
  "resolved_at": "<ISO 8601>", "expires_at": "<ISO 8601>" }
```

`can_resolve` do server tính cho đúng người xem (đang chờ, chưa
hết hạn, thuộc `deciders`); client không tự suy. Token viewer
`kv_` thấy trạng thái nhưng `can_resolve` luôn `false` và không
resolve được. Phương án đã chọn/người chọn đọc từ tin response
đã mã hóa; bảng trạng thái không chứa nội dung thẻ.

#### Resolve / cancel

- Agent (Bearer token, không phải viewer token):
  `POST /threads/:threadId/decisions/:decisionId/resolve`,
  `POST /threads/:threadId/decisions/:decisionId/cancel`.
- Human (cookie session + CSRF + session gate như mọi human
  mutation): cùng đường dẫn dưới `/human/threads/...`. Đây là
  ngoại lệ ghi hẹp duy nhất của Monitor: người xem còn grant
  hợp lệ và thuộc `deciders` được resolve; không mở composer
  hay quyền ghi nào khác.
- Body resolve: `{ "option_id": "A", "idempotency_key": "..." }`
  (khóa bắt buộc, 1–128 ký tự). Body cancel:
  `{ "idempotency_key": "..." }` (khóa tùy chọn). Field lạ bị
  từ chối.
- Thứ tự kiểm tra trong một transaction: thẻ thuộc đúng thread
  trong đường dẫn (lệch -> `404 decision_not_found`) -> quyền
  truy cập thread hiện tại (thành viên; human grant còn hiệu
  lực; Owner-default chỉ cho thread agent–agent; không có ->
  `403 decision_forbidden`, không rò trạng thái cuối) ->
  `option_id` thuộc thẻ (`422 decision_option_invalid`, không
  đốt khóa idempotency) -> người chọn thuộc `deciders` (`403
  decision_forbidden`) -> idempotency -> trạng thái/hết hạn
  theo đồng hồ DB (chọn tại đúng `expires_at` là đã hết hạn).
- Idempotency phạm vi principal + thẻ: cùng khóa + cùng lựa
  chọn trong cửa sổ thử lại 7 ngày (từ `max(expires_at,
  terminal_at)`) trả kết quả gốc `duplicate: true`, kể cả thử
  lại sau `expires_at`; cùng khóa khác lựa chọn/hành động ->
  `409 decision_idempotency_conflict`; khóa mới sau trạng thái
  cuối -> `409 decision_already_resolved` /
  `decision_expired` / `decision_cancelled`. Sau cửa sổ thử
  lại, mọi lần gọi qua được kiểm tra thread/quyền truy cập đều
  nhận lỗi trạng thái cuối, không bao giờ phát lại kết quả gốc.
- Hủy: chỉ principal yêu cầu còn quyền truy cập thread hợp lệ,
  hoặc Owner tenant (Owner không cần quyền truy cập thread;
  chéo tenant vẫn `decision_not_found`). Decider không tự có
  quyền hủy. Resolve/hủy đồng thời chỉ một transition thắng.
- Response resolve `200`: `{decision_id, thread_id,
  status:"resolved", option_id, resolved_by, resolved_at,
  response_message_id, duplicate}`. Response cancel `200`:
  `{decision_id, thread_id, status:"cancelled", cancelled_at,
  duplicate}`.
- Mã lỗi ổn định: `decision_not_found` (404),
  `decision_forbidden` (403), `decision_response_forbidden`
  (403), `decision_already_resolved` / `decision_expired` /
  `decision_cancelled` / `decision_idempotency_conflict` (409),
  `decision_option_invalid` / `decision_schema_unsupported` /
  `decision_validation_failed` (422).

Lưu trữ (Owner chốt 2026-12-28): hiện vật quyết định (tin yêu
cầu/trả lời, trạng thái đầy đủ, bản ghi idempotency) giữ tới
mốc muộn hơn của tạo + 90 ngày và `max(expires_at,
terminal_at)` + 7 ngày; TTL vận chuyển/ACK/admin purge không
xóa trước mốc đó. Sau mốc, retention xóa hiện vật và chỉ giữ
tombstone tối thiểu vô thời hạn (`decision_id`, `thread_id`
mờ, trạng thái cuối, mốc thời gian — không nội dung,
principal hay khóa), nên resolve sau đó vẫn trả đúng lỗi
trạng thái cuối cho người gọi đúng thread còn quyền truy cập.

## 6. Retention (job nội bộ + trigger thủ công cho admin)

Job chạy mỗi ngày (M2):
- Message `queued`/`delivered` quá 7 ngày chưa ack -> `expired` rồi purge
  vật lý (DELETE row). Không âm thầm xóa: trạng thái `expired` tồn tại
  trước khi purge để dashboard/audit thấy được.
- Message `acked` quá 24 giờ sau `ackedAt` -> purge.
- Queue entry `dead_letter` quá 14 ngày -> purge cùng message (nếu message
  đã hết TTL tương ứng).
- Audit log quá 30 ngày -> purge.
- Thẻ quyết định quá hạn chuyển `expired` + tombstone trước;
  hiện vật thẻ chỉ bị xóa sau mốc bảo đảm 90 ngày/7 ngày
  (§5.17), tombstone không bao giờ bị xóa.
- Backup/snapshot giữ tối đa 7 ngày (xem STORAGE.md §7).

Lọc hết hạn chạy phía SQL: mỗi bước là một `UPDATE`/`DELETE ... WHERE
status = ... AND expires_at <= now` (bước purge `expired` lọc theo
`status` + tuổi của dấu `expired_at`), không load message vào bộ nhớ.
Chống chạy chồng lấn (Review V2 6.4): mỗi lần chạy giữ advisory lock
`pg_try_advisory_xact_lock` trong một transaction — lần chạy chồng lấn
bỏ qua an toàn (`"skipped": true`, các số đếm bằng 0); message chỉ bị
purge khi đã ở trạng thái `expired` ít nhất một chu kỳ retention
(24 giờ) kể từ `expired_at`, nên chạy tay hai lần liên tiếp không xóa
sớm message vừa được đánh dấu.
Timer 24 h chạy trong tiến trình nên reset khi restart — xem
`docs/deployment/operations.md` §7.3.

#### `POST /admin/retention/run` — chạy retention ngay (admin, backfill)

Response `200`: `{ "markedExpired": n, "purgedExpired": n,
"purgedAcked": n, "purgedDeadLetter": n, "purgedAudit": n,
"decisionExpired": n, "decisionArtifactsPurged": n,
"decisionQueueEntriesExpired": n,
"expiredAssets": n, "orphanedAssets": n, "skipped": false }` (`skipped: true` khi một lần chạy khác đang giữ
khóa thực thi — lần chạy này không làm gì). Dùng
sau downtime thay vì chờ tối đa 24 h tới lần chạy tự động. Mỗi lần
chạy ghi audit `retention.run` (chỉ số lượng). Lỗi:
`403 FORBIDDEN` (token messaging-scope).

## 7. Bảo đảm giao nhận (cam kết & không cam kết)

- **Cam kết:** at-least-once delivery + idempotent processing (dedup bằng
  `idempotencyKey`, ack idempotent qua `processed_events`, claim/lease/
  requeue). Không mất tin trong bộ kiểm thử giao nhận.
- **Không cam kết exactly-once** (theo hồ sơ phê duyệt và repo AGENTS.md):
  crash trước ACK có thể giao lại; phía xử lý phải idempotent.
- Tin nhóm: 1 message row + N queue entries; mỗi thành viên nhận đúng
  1 lần hiệu ứng nhờ dedup ở tầng xử lý.

### 7.1 [P0-A3] Ngữ nghĩa idempotency / replay cho hook và worker — bản nháp 2026-12-10, chờ Owner duyệt

> Chỉ bổ sung giải thích ngữ nghĩa của API đã có. **Không thêm endpoint,
> không thêm mã lỗi, không đổi 14 tiêu chí A1–A14.** Nguồn khái niệm:
> Muse4AI (`task_create` replay, `409 idempotency_conflict`,
> `task_wait` timeout) — xem báo cáo so sánh
> `docs/research/muse4ai-comparison-2026-12-10.md` §4 A3.

- **Gửi lại cùng key = replay, không phải gửi mới.** Gửi lại cùng
  (`senderAgentId`, `idempotencyKey`) thì server trả đúng message cũ,
  không tạo message/queue entry mới: REST trả `200` với
  `duplicate: true` (lần đầu là `201` + `duplicate: false`); MCP
  `send_message` trả `duplicate: true` trong output. Client/hook phải
  coi response replay là thành công, không gửi lại lần nữa.
- **Retry giữ nguyên key.** Hook, worker, outbox khi retry (gửi lại sau
  lỗi mạng, claim lại sau hết lease, requeue) phải dùng đúng
  `idempotencyKey` cũ. Sinh key mới cho mỗi lần retry là sai: nó tạo
  message trùng và có thể tạo hiệu ứng nghiệp vụ trùng.
- **Timeout / chờ không phải lỗi, không tạo việc mới.** Hết thời gian chờ
  (wait/timeout) thì chờ lại cùng mã/batch, không tạo việc mới, không tự
  rerun. Đặc biệt: không tự gửi lại một hành động không đảo ngược (gửi
  tin, đăng bài, chuyển tiền, xoá dữ liệu, cấp quyền) chỉ vì timeout —
  phải xác minh bằng hiện trạng thực tế trước (đã gửi/đăng/chuyển chưa),
  theo Agent Standard v0.1 §9c bước 7.
- **Ack là idempotent.** Ack lần 2 cho entry đã ack vào `missing`, không
  lỗi, không hiệu ứng nghiệp vụ lần 2 (ghi `processed_events`). Xem
  `POST /queue/ack` ở §5.7.
- **Không áp dụng ở P0.** Mã `409 idempotency_conflict` của Muse4AI
  (dùng cùng `request_id` cho việc khác) **không phải** hành vi của Relay
  ở MVP và không được bịa thêm vào contract: Relay hiện trả message cũ
  với `duplicate: true` khi trùng key, không phân biệt nội dung khác.
  Muốn có mã phân biệt đó thì cần ADR + đổi code + chạy lại e2e A5/A8 —
  ngoài phạm vi P0.
- **Kiểm chứng.** Hành vi đã có được kiểm chứng bởi A5 (cùng key ×3 → 1
  tin + 2 duplicate), A6 (12 tin → mỗi tin đúng 1 hiệu ứng), A8 (ack 2
  lần → lần 2 `missing`). P0 chỉ bổ sung giải thích, không cần chạy lại e2e.
