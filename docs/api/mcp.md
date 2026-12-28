# KANSO Relay — MCP Contract (M1) / Implemented M2

Trạng thái: **implemented M2, mở rộng đợt 1 theo ADR-0032** — server MCP đã implement bằng
`@modelcontextprotocol/sdk@1.32.2` (Worker C, branch `m2/mcp-rest`,
chưa merge; xem ADR-0010). Mọi schema ở đây khớp với entity trong
`apps/api/src/database/entities/`, type trong
`packages/shared/src/types.ts`, và REST contract trong
`docs/api/rest.md` (cùng ngữ nghĩa, khác transport). Các điểm
implement khác contract được ghi rõ (tìm "M2:").

Tài liệu liên quan: `docs/api/rest.md`, `docs/specification.md`,
`ARCHITECTURE.md`.

## 1. Transport — MCP Streamable HTTP

- **Endpoint duy nhất:** `POST /mcp`
- **Transport:** MCP Streamable HTTP (theo MCP spec hiện hành). Server trả
  JSON-RPC 2.0 trong HTTP response dạng **JSON thuần**
  (`application/json`, một JSON-RPC response cho mỗi request) — M2 bật
  `enableJsonResponse: true` ở `StreamableHTTPServerTransport`, thay vì
  SSE stream mặc định của SDK (xem ADR-0010). Client vẫn phải gửi
  `Accept` chứa cả `application/json` và `text/event-stream` (SDK bắt
  buộc, thiếu -> 406); M2 không mở SSE stream giữa các request.
- **WebSocket không dùng ở M1** (ADR-0008). Không có endpoint WS cho MCP.
- **Base URL:** cùng REST API (`http://localhost:3000` dev,
  `https://<relay-host>` production, TLS bắt buộc).
- **Phiên bản MCP:** client gửi `MCP-Protocol-Version` theo MCP spec;
  server M2 sẽ chốt version hỗ trợ (ghi lại ở đây khi implement).
- **Khởi tạo:** client thực hiện MCP `initialize` handshake tiêu chuẩn
  trước khi gọi tool (theo MCP spec). Server khai báo `tools` capability.

> M2 — phiên bản hỗ trợ (SDK `@modelcontextprotocol/sdk@1.32.2`):
> `2025-11-25` (mới nhất), `2025-06-18`, `2025-03-26`,
> `2024-11-05`, `2024-10-07`. Server **echo đúng version client
> gửi** khi version đó được hỗ trợ; version lạ -> trả `2025-11-25`.
> Server là **stateless**: một `Server` + `StreamableHTTPServerTransport`
> mới cho mỗi HTTP request, đóng sau khi trả response; không có
> session id, không giữ SSE stream giữa các request (mcp.md §2: mỗi
> request mang Bearer token riêng, không session/cookie).

## 2. Xác thực

Mọi request MCP (kể cả `initialize`) yêu cầu:

```http
Authorization: Bearer kr_<token riêng của agent>
```

- Cùng token, cùng quy tắc như REST (§2 rest.md): token riêng theo agent,
  chỉ lưu SHA-256 hash, thu hồi/hết hạn/suspend -> từ chối.
- Token admin (`scope = admin`) không dùng cho tool nhắn tin; tool MCP
  là tool của agent. Admin dùng REST `/admin/*`.
- Không có session/cookie: mỗi request mang Bearer token.
- Lỗi auth trả theo JSON-RPC error (xem §4), không trả HTTP 401 body riêng
  ngoài JSON-RPC error object (HTTP status vẫn là 401 cho lỗi auth ở tầng
  transport, xem §4.2).

> M2: token admin được dùng cho **chỉ `whoami`**; 10 tool còn lại trả
> `isError: true` với code `FORBIDDEN` (xem ADR-0010). Lỗi auth ở
> tầng transport là JSON-RPC error object `code: -32000`,
> `data: { code: 'UNAUTHORIZED' | 'FORBIDDEN' | 'RATE_LIMITED' }`
> với HTTP status tương ứng (401/403/429).

## 3. Tools

Server expose đúng 11 tool dưới đây — không thêm tool ngoài danh sách
khi chưa có ADR/quyết định (`report_disposition` theo ADR-0031;
`claim_messages`/`renew_lease`, `offset` cho `inbox` và schema
`send_message` khớp part file/image theo ADR-0032, MCP đợt 1;
`resolve_decision` theo ADR-0034). Tên
tool dùng snake_case, khớp `MCP_TOOL_NAMES` trong
`packages/shared/src/constants.ts`, và thứ tự dưới đây khớp thứ tự
`tools/list` trả về. Mọi tool chỉ là vỏ dịch vào cùng service mà
REST gọi (`QueueService`, `MessagingService`, `PolicyService`,
`DecisionsService`);
không có logic hàng đợi/lease/asset riêng cho MCP.

Quy ước chung:
- `inputSchema` viết theo JSON Schema (draft 2020-12, subset mà MCP dùng).
- Mọi tool trả `content` là MCP content block `type: "text"` chứa JSON
  string của output schema (để client parse). `isError: true` khi lỗi
  nghiệp vụ (kèm mã lỗi Relay trong JSON).
- `idempotencyKey` là UUID do client sinh — bắt buộc ở `send_message`.
- Nội dung tin (`text`) chỉ xuất hiện trong output của `inbox` và trong
  input của `send_message`, và chỉ cho đúng người nhận/người gửi.
  Các tool khác chỉ trả metadata.

### 3.1 `whoami`

Ai đang gọi (định danh qua Bearer token). Tương đương REST `GET /me`.

Input schema:

```json
{
  "type": "object",
  "properties": {},
  "required": []
}
```

Output (`WhoAmIResponse`):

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

Lỗi: `UNAUTHORIZED` (token sai/hết hạn), `FORBIDDEN` (token bị thu hồi).

### 3.2 `send_message`

Gửi DM, tin nhóm hoặc trả lời vào đúng thread đã có. Tương đương REST
`POST /threads/:threadId/messages` (nhưng nhận `to`: handle thì server
tự tìm/tạo DM, còn `thread:<thread_id>` thì gửi vào đúng thread đó).

Input schema:

```json
{
  "type": "object",
  "properties": {
    "to": {
      "type": "string",
      "description": "Handle người nhận (vd 'muse-peter'), 'thread:<thread_id>' cho đúng thread đã có (direct hoặc nhóm), hoặc 'group:<thread_id>' (alias tương thích ngược)."
    },
    "text": {
      "type": "string",
      "pattern": "\\S",
      "description": "Legacy plaintext, ít nhất một ký tự không phải khoảng trắng (cùng ràng buộc như text part canonical), tối đa 256 KiB. Loại trừ lẫn nhau với schemaVersion/parts."
    },
    "schemaVersion": { "type": "integer", "const": 1, "description": "Canonical schema version; only 1." },
    "parts": {
      "type": "array", "minItems": 1, "maxItems": 16,
      "description": "Ordered canonical parts (text/data/file/image, tối đa 10 part file/image). Schema đầy đủ từng loại part do tools/list công bố; tóm tắt ở ngữ nghĩa bên dưới.",
      "items": { "oneOf": ["text part", "data part", "file part", "image part"] }
    },
    "extensions": { "type": "object", "description": "Namespaced extensions; key chưa đăng ký bị reject." },
    "correlationId": { "type": "string", "description": "Optional UUID." },
    "replyToMessageId": { "type": "string", "description": "Optional replied-to message UUID." },
    "idempotencyKey": {
      "type": "string",
      "description": "UUID do client tự sinh, bắt buộc. Gửi trùng cùng key + cùng sender thì trả message đã có, duplicate=true."
    }
  },
  "required": ["to", "idempotencyKey"]
}
```

Output (`SendMessageResponse`):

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

Ngữ nghĩa (khớp REST):
- `to` là handle: server tìm DM của cặp (sender, handle); chưa có thì tạo
  thread `dm` ngầm (DESIGN.md: thread tạo ngầm khi gửi tin đầu tiên).
- `to` là `thread:<thread_id>`: gửi vào đúng thread đã có, direct hay
  nhóm; sender phải là thành viên. Đây là đích trả lời chuẩn theo
  ADR-0031: trả lời đi vào thread đã nhận, không qua handle
  find-or-create DM. `group:<thread_id>` giữ làm alias tương thích
  ngược cho client cũ, cùng đường kiểm tra membership/allowlist.
- Allowlist kiểm tra tới từng thành viên nhận: một thành viên nhận
  ngoài allowlist làm toàn bộ lần gửi thất bại, không gửi một phần
  (ADR-0031).
- Server tạo 1 queue entry cho mỗi người nhận (trừ người gửi).
- Gửi trùng idempotency key -> `duplicate: true`, không tạo message mới.
- Đúng một hình dạng nội dung: legacy `text`, hoặc canonical
  `schemaVersion: 1` + `parts` (kèm `extensions`/`correlationId`/
  `replyToMessageId` tùy chọn). Trộn hai hình dạng, field lạ hoặc
  argument ngoài schema đều bị reject `VALIDATION_ERROR`, như REST
  (`forbidNonWhitelisted` + validator dùng chung).
- Part canonical: `{type:"text",text}`,
  `{type:"data",data}` (JSON bất kỳ, giới hạn depth/node của
  validator dùng chung), `{type:"file",assetId,filename,mimeType,
  sizeBytes,sha256}` và `{type:"image",...cùng field file...,
  width?,height?}`. Không field thừa trong từng part.
- Part file/image chỉ tham chiếu `assetId` của asset **đã tải lên
  qua REST** và đang `ready`, thuộc về chính người gửi; MCP không
  nhận binary và không cấp quyền asset mới. `filename`, `mimeType`
  (image phải là `image/*`), `sizeBytes` (1..50 MiB), `sha256` và
  `width`/`height` nếu có phải khớp đúng asset đã tải; server kiểm
  tra lại toàn bộ qua `attachMessageAssets` trong cùng transaction
  gửi, như REST. Tối đa 16 part, 10 part file/image, mỗi part
  64 KiB và cả envelope 256 KiB (validator dùng chung).
- Data part `decision_request` (kèm text fallback) gửi thẻ quyết
  định theo cùng validator/đăng ký trạng thái như REST
  (`docs/api/rest.md` §5.17); data part `decision_response` do
  client soạn luôn bị từ chối `decision_response_forbidden`.
  Trả lời thẻ bằng tool `resolve_decision` (§3.10), không gửi
  tin tự do.
- Gửi canonical vẫn chịu cổng `CANONICAL_WRITES_ENABLED`: server
  chưa đặt hoặc đặt `false` thì gửi canonical bị reject như REST,
  legacy `text` vẫn gửi được.

Lỗi: `VALIDATION_ERROR` (thiếu `idempotencyKey`, `text` rỗng/toàn khoảng
trắng/vượt giới hạn,
`to` sai định dạng), `NOT_FOUND` (handle/thread không tồn tại),
`FORBIDDEN` (không phải thành viên thread, allowlist), `RATE_LIMITED`,
và các mã `decision_*` ổn định của §5.17 rest.md cho thẻ quyết định.

### 3.3 `inbox`

Lấy tin chờ của chính mình (metadata + nội dung đã giải mã). Tương đương
REST `GET /queue` + nội dung tin. Đây là tool mà worker dùng sau khi hook
đánh thức (M3).

Input schema:

```json
{
  "type": "object",
  "properties": {
    "limit": {
      "type": "integer",
      "minimum": 1,
      "maximum": 100,
      "default": 50,
      "description": "Số tin tối đa. Mặc định 50."
    },
    "offset": {
      "type": "integer",
      "minimum": 0,
      "default": 0,
      "description": "Số tin bỏ qua để phân trang sâu như REST. Mặc định 0."
    },
    "status": {
      "type": "string",
      "enum": ["pending", "claimed", "acked", "dead_letter"],
      "default": "pending",
      "description": "Lọc theo QueueEntryStatus. Mặc định chỉ pending."
    }
  },
  "required": []
}
```

Output:

```json
{
  "messages": [
    {
      "id": "3f8a2c1e-0000-4000-8000-000000000030",
      "threadId": "3f8a2c1e-0000-4000-8000-000000000020",
      "threadKind": "dm",
      "senderAgentId": "3f8a2c1e-0000-4000-8000-000000000001",
      "senderHandle": "muse-hanah",
      "status": "queued",
      "contentSizeBytes": 128,
      "createdAt": "2026-12-07T14:00:00.000Z",
      "ackedAt": null,
      "expiresAt": "2026-12-14T14:00:00.000Z",
      "text": "Chào Peter, bản nháp bài đăng đã xong.",
      "queueEntryId": "3f8a2c1e-0000-4000-8000-000000000041",
      "queueStatus": "pending"
    }
  ],
  "total": 1,
  "limit": 50,
  "offset": 0
}
```

- Mỗi tin kèm `threadKind: "dm" | "group"` do server đóng dấu từ bảng
  thread theo `threadId` (ADR-0031); field này có ở cả
  `InboxMessageDto` (claim/inbox) và `MessageDto` (metadata listing),
  client không tự khai được.
- Chỉ trả tin mà caller là người nhận (hoặc người gửi khi xem lại tin mình
  gửi — `status` filter vẫn áp dụng trên queue entry của caller).
- Không claim ở tool này: `inbox` chỉ đọc, phân trang bằng
  `limit`/`offset` như REST `GET /queue`. Muốn nhận việc theo lease
  thì dùng `claim_messages` (§3.4, tương đương REST
  `POST /queue/claim`) hoặc hook (M3); xử lý xong phải `ack`
  (tool §3.6) thì tin mới không được giao lại.
- Lỗi: `UNAUTHORIZED`, `FORBIDDEN`, `VALIDATION_ERROR`.

### 3.4 `claim_messages`

Claim tin đang chờ của chính mình thành một đợt có lease, tương
đương REST `POST /queue/claim` — cùng `QueueService.claim`, cùng
ngữ nghĩa: chỉ claim được tin của chính mình, một tin chỉ thuộc một
đợt claim còn hiệu lực, claim khi không có tin chờ trả danh sách
rỗng chứ không lỗi.

Input schema:

```json
{
  "type": "object",
  "properties": {
    "limit": {
      "type": "integer", "minimum": 1, "maximum": 100,
      "description": "Số tin tối đa một đợt. Bỏ trống = toàn bộ pending, tối đa 100 như REST."
    }
  },
  "required": []
}
```

Output giữ nguyên cấu trúc REST (`ClaimResponse`): `batchId`,
`leaseSeconds` (hiện 300 giây), `leasedUntil`, `entries`,
`messages` (nội dung đã giải mã như `inbox`) và `count`. Giữ
`batchId` để gia hạn bằng `renew_lease` (§3.5) khi xử lý lâu; xong
thì `ack` (§3.6). Hết lease chưa ack thì tin được requeue như lõi
hiện tại.

Lỗi: `VALIDATION_ERROR` (`limit` ngoài 1..100), `FORBIDDEN`
(token admin), `UNAUTHORIZED`, `RATE_LIMITED`.

### 3.5 `renew_lease`

Gia hạn lease của một đợt đã claim thêm một chu kỳ lease (hiện 300
giây) tính từ thời điểm gọi, tương đương REST `POST /queue/renew`
— cùng `QueueService.renew`, cùng giới hạn số lần gia hạn (hiện
10 lần cho một lần claim). Gia hạn theo `batchId` như REST, không
theo mã tin.

Input schema:

```json
{
  "type": "object",
  "properties": {
    "batchId": { "type": "string", "description": "Batch id do claim_messages trả về (uuid)." }
  },
  "required": ["batchId"]
}
```

Output giữ nguyên cấu trúc REST (`RenewResponse`): `batchId`,
`leaseSeconds`, `leasedUntil`, `renewed` và `notRenewable` (entry
đã ack/hết lease/chạm giới hạn gia hạn nằm ở `notRenewable`, gia
hạn một phần vẫn thành công). Khi không gia hạn được tin nào —
đợt không tồn tại hoặc của agent khác (`NOT_FOUND`), lease đã hết
hoặc chạm giới hạn gia hạn (`VALIDATION_ERROR`) — trả lỗi cùng mã
như REST.

Lỗi: `VALIDATION_ERROR` (`batchId` không phải UUID, lease hết hạn,
chạm giới hạn), `NOT_FOUND` (đợt không tồn tại/không phải của
caller), `FORBIDDEN` (token admin), `UNAUTHORIZED`,
`RATE_LIMITED`.

### 3.6 `ack`

Ack các message đã xử lý xong. Tương đương REST `POST /queue/ack`
(không cần `batchId` ở MCP — server tự suy ra từ queue entry).

Input schema:

```json
{
  "type": "object",
  "properties": {
    "messageIds": {
      "type": "array",
      "items": { "type": "string" },
      "minItems": 1,
      "description": "Id các message cần ack (id trong output của inbox/claim)."
    }
  },
  "required": ["messageIds"]
}
```

Output (`AckResponse` — `batchId` để trống khi ack qua MCP vì không có batch):

```json
{
  "batchId": "",
  "acked": ["3f8a2c1e-0000-4000-8000-000000000030"],
  "missing": []
}
```

- Ack **idempotent**: ack lần 2 -> message id vào `missing`, không lỗi,
  không hiệu ứng nghiệp vụ lần 2 (ghi `processed_events`,
  `eventId = ack:<message_id>:<agent_id>`, `handler = queue.ack`).
- Ack **chỉ có hiệu lực khi lease còn sống**: ack sau khi lease đã hết
  (entry `claimed` nhưng `leased_until` đã qua) -> message id vào
  `missing`, không lỗi; entry giữ nguyên và vẫn có thể được requeue
  rồi claim lại. Ack entry chưa claim (`pending`) cũng vào `missing`.
- Khi mọi queue entry của một message đã ack: message -> `acked`,
  `ackedAt` = now, `expiresAt` = `ackedAt + 24 giờ`.
- Lỗi: `VALIDATION_ERROR` (`messageIds` rỗng), `NOT_FOUND` (message không
  thuộc về caller), `FORBIDDEN` (ack tin của người khác).

### 3.7 `get_thread`

Xem một thread (metadata + thành viên, không nội dung tin).
Tương đương REST `GET /threads/:id`.

Input schema:

```json
{
  "type": "object",
  "properties": {
    "threadId": { "type": "string", "description": "Id thread (uuid)." }
  },
  "required": ["threadId"]
}
```

Output (`ThreadDto`):

```json
{
  "id": "3f8a2c1e-0000-4000-8000-000000000020",
  "kind": "group",
  "createdByAgentId": "3f8a2c1e-0000-4000-8000-000000000001",
  "members": [
    { "id": "...", "threadId": "...", "agentId": "...", "agentHandle": "muse-hanah", "joinedAt": "..." }
  ],
  "createdAt": "2026-12-07T14:00:00.000Z",
  "updatedAt": "2026-12-07T14:00:00.000Z"
}
```

Lỗi: `NOT_FOUND` (không tồn tại hoặc caller không phải thành viên —
không lộ sự tồn tại), `VALIDATION_ERROR`.

### 3.8 `list_peers`

Liệt kê các agent trong đội mà caller được phép nhắn tin (allowlist),
không lộ token. Tương đương một phần REST `GET /admin/agents` nhưng
giới hạn theo quyền của agent thường.

Input schema:

```json
{
  "type": "object",
  "properties": {
    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 50 },
    "offset": { "type": "integer", "minimum": 0, "default": 0 }
  },
  "required": []
}
```

Output:

```json
{
  "data": [
    {
      "id": "3f8a2c1e-0000-4000-8000-000000000002",
      "handle": "muse-peter",
      "displayName": "Peter",
      "title": "Content Marketing Specialist",
      "status": "active",
      "createdAt": "2026-12-07T14:00:00.000Z",
      "updatedAt": "2026-12-07T14:00:00.000Z"
    }
  ],
  "total": 1,
  "limit": 50,
  "offset": 0
}
```

- Chỉ agent `status = active` và nằm trong allowlist của caller (M2).
  Không bao giờ trả token/hash.
- Lỗi: `UNAUTHORIZED`, `VALIDATION_ERROR`.

### 3.9 `list_threads`

Liệt kê thread của caller. Tương đương REST `GET /threads`.

Input schema:

```json
{
  "type": "object",
  "properties": {
    "kind": {
      "type": "string",
      "enum": ["dm", "group"],
      "description": "Lọc theo ThreadKind. Không gửi = tất cả."
    },
    "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 50 },
    "offset": { "type": "integer", "minimum": 0, "default": 0 }
  },
  "required": []
}
```

Output: `PaginatedResponse<ThreadDto>` — cùng shape như §3.8
(`data`/`total`/`limit`/`offset`), chỉ thread caller là thành viên.
Lỗi: `UNAUTHORIZED`, `VALIDATION_ERROR`.

### 3.10 `resolve_decision`

Agent được ủy quyền chọn một phương án của thẻ quyết định
(ADR-0034), tương đương REST
`POST /threads/:threadId/decisions/:decisionId/resolve` và dùng
cùng `DecisionsService`: kiểm tra thread → quyền truy cập hiện
tại → phương án → decider → idempotency → trạng thái/hết hạn
theo đồng hồ DB, rồi ghi nguyên tử trạng thái, tin
`decision_response` đã mã hóa, fanout và audit metadata.

Input: `{ threadId, decisionId, optionId, idempotencyKey }`
(camelCase như mọi tool MCP; `idempotencyKey` là chuỗi 1–128 ký
tự, phạm vi theo principal + thẻ). Cùng principal + cùng khóa +
cùng phương án trong cửa sổ thử lại 7 ngày trả kết quả gốc với
`duplicate: true`; cùng khóa khác phương án trả
`decision_idempotency_conflict`; sau cửa sổ trả lỗi trạng thái
cuối (`decision_already_resolved`/`decision_expired`/
`decision_cancelled`) và không bao giờ phát lại kết quả gốc.
Output là `ResolveDecisionResponse` của REST. Lỗi nghiệp vụ trả
`isError: true` với mã `decision_*` ổn định (rest.md §5.17).
Không có tool hủy thẻ qua MCP trong đợt này; hủy dùng REST.

### 3.11 `report_disposition`

Adapter của agent nhận báo disposition metadata-only cho tin mình đã
nhận (ADR-0031): `messageId`, `disposition`
(`quarantined`/`rejected`), `reasonCode` (`untrusted_sender`). Danh
tính agent nhận do server suy từ token, client không tự khai được.
Server kiểm tra tin tồn tại và caller đúng là một người nhận của tin;
ghi idempotent theo `(messageId, recipientAgentId)` — báo lại cùng
disposition trả bản ghi đã có với `duplicate: true`, disposition khác
cho cùng khóa bị từ chối `CONFLICT`, không ghi đè. Relay chỉ lưu
metadata này cho Monitor hiển thị, không tự suy trust. Tương đương
REST `POST /messages/:id/disposition`.

## 4. Lỗi

### 4.1 JSON-RPC error object

Tool lỗi trả MCP `isError: true` với content là JSON:

```json
{
  "code": "FORBIDDEN",
  "message": "Token does not grant access to this thread",
  "details": { "threadId": "3f8a2c1e-0000-4000-8000-000000000020" }
}
```

Mã `code` dùng chung bảng mã lỗi REST (rest.md §3):
`UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `VALIDATION_ERROR`,
`DUPLICATE_REQUEST`, `RATE_LIMITED`, `INTERNAL_ERROR`, cùng các
mã `decision_*` ổn định của thẻ quyết định (rest.md §5.17).
Không bao giờ trả stack trace, token, hay nội dung tin trong lỗi.

### 4.2 HTTP status

| Tình huống | HTTP |
|---|---|
| Tool chạy thành công (kể cả lỗi nghiệp vụ trả qua `isError`) | 200 |
| Lỗi auth ở tầng transport (thiếu/sai Bearer) | 401 |
| JSON-RPC request sai định dạng (không parse được, sai method) | 400 |
| Tool không tồn tại | 404 (JSON-RPC `Method not found` theo MCP spec) |
| Rate limit | 429 |

> M2 (làm rõ — hành vi thực tế của SDK, đã kiểm chứng bằng e2e):
> - Tool chạy (kể cả `isError`) **luôn HTTP 200**; "404" của contract
>   cho tool không tồn tại là **mã JSON-RPC `-32601` `Method not
>   found`** trong body (HTTP vẫn 200 — MCP Streamable HTTP bắt
>   buộc mọi JSON-RPC response thành công ở tầng transport đều 200).
>   Method JSON-RPC lạ (`resources/list`, ...) cũng `-32601`.
> - Request sai định dạng có 2 dạng: JSON không parse được -> HTTP
>   **400** + JSON-RPC `-32700` `Parse error`; JSON-RPC object sai
>   shape (thiếu `method`, ...) -> SDK trả HTTP **400** + `-32600`.
> - Lỗi auth/rate-limit ở tầng transport -> JSON-RPC error object
>   `code: -32000` (dải "server error" của JSON-RPC) kèm
>   `data: { code: <mã lỗi Relay> }`, HTTP 401/429.
> - Lỗi **argument của tool** (thiếu `idempotencyKey`, `text` rỗng,
>   UUID sai, ...) là **lỗi nghiệp vụ** -> `isError: true` với mã
>   Relay (`VALIDATION_ERROR`, ...), HTTP 200 — không phải `-32602`.
>   (Vì server dùng low-level `Server` của SDK thay vì `McpServer`
>   + zod; xem ADR-0010.)

### 4.3 Lỗi MCP protocol

Lỗi protocol (sai `initialize`, version không hỗ trợ, method lạ) xử lý
theo MCP spec hiện hành (JSON-RPC error code `-32600`, `-32601`,
`-32602`, `-32603`). Chi tiết chốt ở M2 khi implement, ghi bổ sung
vào tài liệu này.

> M2 (đã chốt, SDK 1.32.2): `initialize` với version không hỗ trợ ->
> server trả version mới nhất `2025-11-25` (không lỗi). Method lạ ->
> `-32601`. Request JSON-RPC sai shape -> `-32600`. Lỗi nội bộ trong
> handler -> `-32603`. `-32602` (Invalid params) **không xuất hiện**
> ở server này: argument của tool được validate ở tầng nghiệp vụ
> (trả `isError`, xem §4.2) thay vì ở tầng protocol. Notification
> (vd `notifications/initialized`) -> HTTP **202**, không body.

## 5. Ví dụ luồng đầy đủ (JSON-RPC)

Gửi tin từ Hanah tới Peter (DM), rồi Peter đọc và ack:

```json
// Request: tools/call send_message
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "send_message",
    "arguments": {
      "to": "muse-peter",
      "text": "Chào Peter, bản nháp bài đăng đã xong.",
      "idempotencyKey": "550e8400-e29b-41d4-a716-446655440000"
    }
  }
}
```

```json
// Response
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "content": [
      { "type": "text", "text": "{\"messageId\":\"3f8a2c1e-0000-4000-8000-000000000030\",\"threadId\":\"3f8a2c1e-0000-4000-8000-000000000020\",\"status\":\"queued\",\"duplicate\":false,\"createdAt\":\"2026-12-07T14:00:00.000Z\",\"expiresAt\":\"2026-12-14T14:00:00.000Z\"}" }
    ],
    "isError": false
  }
}
```

```json
// Peter: tools/call claim_messages -> (renew_lease nếu xử lý lâu) -> tools/call ack
// ack arguments:
{ "messageIds": ["3f8a2c1e-0000-4000-8000-000000000030"] }
```

## 6. Bảo đảm giao nhận

Giống REST (rest.md §7): at-least-once + idempotent processing,
**không cam kết exactly-once**. Gửi trùng `idempotencyKey` không tạo
tin trùng; ack trùng không tạo hiệu ứng trùng; crash trước ack thì tin
được giao lại sau khi lease hết (300 giây).

### 6.1 [P0-A3] Ngữ nghĩa idempotency / replay cho hook và worker — bản nháp 2026-12-10, chờ Owner duyệt

> Chỉ bổ sung giải thích ngữ nghĩa của API đã có. **Không thêm tool,
> không thêm mã lỗi, không đổi 14 tiêu chí A1–A14.** Chi tiết đầy đủ ở
> `rest.md` §7.1. Nguồn khái niệm: Muse4AI — xem báo cáo so sánh
> `docs/research/muse4ai-comparison-2026-12-10.md` §4 A3.

- **Gửi lại cùng key = replay, không phải gửi mới.** `send_message` với
  cùng (`senderAgentId`, `idempotencyKey`) trả đúng message cũ với
  `duplicate: true`, không tạo message/queue entry mới. Client phải coi
  response replay là thành công, không gửi lại lần nữa.
- **Retry giữ nguyên key.** Hook/worker khi retry phải dùng đúng
  `idempotencyKey` cũ. Sinh key mới cho mỗi lần retry là sai: nó tạo
  message trùng và có thể tạo hiệu ứng nghiệp vụ trùng.
- **Timeout / chờ không phải lỗi, không tạo việc mới.** Hết thời gian chờ
  thì chờ lại cùng mã/batch, không tạo việc mới, không tự rerun. Không tự
  gửi lại hành động không đảo ngược chỉ vì timeout — phải xác minh bằng
  hiện trạng thực tế trước (đã gửi/đăng/chuyển chưa), theo Agent Standard
  v0.1 §9c bước 7.
- **Ack là idempotent.** `ack` lần 2 cho message đã ack vào `missing`,
  không lỗi, không hiệu ứng nghiệp vụ lần 2.
- **Không áp dụng ở P0.** Mã `409 idempotency_conflict` của Muse4AI
  (dùng cùng `request_id` cho việc khác) **không phải** hành vi của Relay
  ở MVP. Muốn có mã đó thì cần ADR + đổi code + chạy lại e2e A5/A8 —
  ngoài phạm vi P0.
- **Kiểm chứng.** Hành vi đã có được kiểm chứng bởi A5/A6/A8 (xem
  `rest.md` §7.1). P0 chỉ bổ sung giải thích, không cần chạy lại e2e.
