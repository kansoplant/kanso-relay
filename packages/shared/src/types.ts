/**
 * Types dùng chung giữa API (`@kanso-relay/api`), Web (`@kanso-relay/web`)
 * và (sau này) hook/agent client — M1.
 *
 * Quy tắc:
 * - CHỈ type/interface + hằng số. KHÔNG runtime dependency, KHÔNG import
 *   từ NestJS/TypeORM.
 * - Mọi tên field khớp 1-1 với entity trong
 *   `apps/api/src/database/entities/` (dạng camelCase ở API, snake_case
 *   ở DB). Đổi tên ở một bên thì phải đổi cả hai bên.
 * - KHÔNG BAO GIỜ có field chứa nội dung plaintext của tin nhắn, token
 *   plaintext, hay ciphertext/nonce trong DTO trả về cho dashboard/admin.
 *   Nội dung giải mã chỉ trả cho đúng người nhận qua endpoint inbox/message
 *   có Bearer token (xem docs/api/rest.md).
 */
import type { JsonValue, MessagePart } from './message-envelope';

// ---------------------------------------------------------------------------
// Enums — khớp với enum Postgres trong migration Init (20261207210000)
// ---------------------------------------------------------------------------

/** Trạng thái agent. Xem `agent.entity.ts`. */
export type AgentStatus = 'active' | 'suspended';

/** Phạm vi token. Xem `agent-token.entity.ts`. */
export type TokenScope = 'messaging' | 'admin';

/** Loại thread: DM 2 thành viên hoặc nhóm N thành viên. */
export type ThreadKind = 'dm' | 'group';

/** Trạng thái message (mức message). Xem `message.entity.ts`. */
export type MessageStatus =
  | 'queued'
  | 'delivered'
  | 'acked'
  | 'expired'
  | 'dead_letter';

/** Stored plaintext format inside the ciphertext (M6). */
export type MessageContentFormat = 'legacy_text' | 'canonical_v1';

/** Trạng thái queue entry (mức từng người nhận). Xem `queue-entry.entity.ts`. */
export type QueueEntryStatus =
  | 'pending'
  | 'claimed'
  | 'acked'
  | 'dead_letter';

/** Vai trò vận hành của agent trong đội (dùng cho hiển thị/phân quyền
 *  ở tầng service, không phải cột DB — agent chỉ lưu `status`). */
export type AgentRole = 'chief_agent' | 'specialist' | 'worker';

// ---------------------------------------------------------------------------
// Agents & tokens
// ---------------------------------------------------------------------------

export interface AgentDto {
  id: string;
  handle: string;
  displayName: string | null;
  status: AgentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAgentRequest {
  /** Handle duy nhất, slug chữ thường, vd `muse-peter`. */
  handle: string;
  displayName?: string;
}

export interface UpdateAgentRequest {
  displayName?: string;
  status?: AgentStatus;
}

/**
 * Token khi liệt kê (admin) — chỉ có hash prefix, KHÔNG có token plaintext.
 * Token plaintext chỉ xuất hiện trong `TokenIssueResponse` (đúng 1 lần).
 */
export interface AgentTokenDto {
  id: string;
  agentId: string;
  tokenPrefix: string;
  scope: TokenScope;
  revokedAt: string | null;
  rotatedAt: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface IssueTokenRequest {
  scope?: TokenScope;
  /** Hạn dùng ISO 8601. Không gửi = không hết hạn. */
  expiresAt?: string;
}

/** Response duy nhất chứa token plaintext — client phải lưu ngay. */
export interface TokenIssueResponse {
  token: string;
  tokenId: string;
  agentId: string;
  tokenPrefix: string;
  scope: TokenScope;
  expiresAt: string | null;
}

export interface RotateTokenResponse extends TokenIssueResponse {
  rotatedTokenId: string;
}

// ---------------------------------------------------------------------------
// Threads & members
// ---------------------------------------------------------------------------

export interface ThreadMemberDto {
  id: string;
  threadId: string;
  agentId: string;
  agentHandle: string;
  joinedAt: string;
}

export interface ThreadDto {
  id: string;
  kind: ThreadKind;
  createdByAgentId: string | null;
  members: ThreadMemberDto[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateThreadRequest {
  kind: ThreadKind;
  /** Handle các thành viên. DM: đúng 1 handle khác người gửi. */
  memberHandles: string[];
}

export interface AddThreadMemberRequest {
  agentHandle: string;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/**
 * Metadata của message — KHÔNG chứa nội dung. Đây là shape trả về cho
 * list/get message và dashboard. Nội dung giải mã chỉ có trong
 * `InboxMessageDto` (trả cho đúng người nhận).
 */
export interface MessageDto {
  id: string;
  threadId: string;
  senderAgentId: string;
  senderHandle: string;
  status: MessageStatus;
  /** Kích thước plaintext (byte) — metadata, không phải nội dung. */
  contentSizeBytes: number;
  contentFormat: MessageContentFormat;
  contentSchemaVersion: number | null;
  correlationId: string | null;
  replyToMessageId: string | null;
  createdAt: string;
  ackedAt: string | null;
  expiresAt: string;
}

export interface SendMessageRequest {
  /**
   * Legacy plaintext shape. Mutually exclusive with the canonical
   * fields below; exactly one shape must be sent.
   */
  text?: string;
  /** Canonical typed-message shape (M6), content fields only. */
  schemaVersion?: number;
  parts?: unknown;
  extensions?: unknown;
  correlationId?: string;
  replyToMessageId?: string;
  /** Khóa idempotency do client tự sinh (UUID), bắt buộc. Gửi trùng
   *  cùng key + cùng sender -> trả message đã có, `duplicate: true`. */
  idempotencyKey: string;
}

export interface SendMessageResponse {
  messageId: string;
  threadId: string;
  status: MessageStatus;
  /** `true` khi gửi trùng idempotency key — không tạo message mới. */
  duplicate: boolean;
  contentFormat: MessageContentFormat;
  contentSchemaVersion: number | null;
  createdAt: string;
  expiresAt: string;
}

/**
 * Admin inspect response: metadata only. It deliberately has no
 * `text`, `parts`, or `extensions`; admin authority is not content
 * authority, so the service must not decrypt for this response.
 */
export interface AdminInspectMessageDto extends MessageDto {
  messageId: string;
  queueEntryId: string;
  queueStatus: QueueEntryStatus;
  contentRedacted: true;
}

/** Một tin trong inbox của người nhận — có nội dung đã giải mã. */
export interface InboxMessageDto extends MessageDto {
  /**
   * Compatibility text projection, recipient only. Legacy rows return
   * the exact original text; canonical rows join text parts with LF
   * (data-only messages project to ''). Canonical clients read parts.
   */
  text: string;
  /** Canonical schema version of the projection (1 for dual-read). */
  schemaVersion: 1;
  messageId: string;
  /** Ordered typed parts; empty only when contentError is present. */
  parts: MessagePart[];
  extensions: Record<string, JsonValue>;
  /** Typed decode failure for this entry only; never carries content. */
  contentError?: { code: string };
  queueEntryId: string;
  queueStatus: QueueEntryStatus;
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

export interface QueueEntryDto {
  id: string;
  messageId: string;
  recipientAgentId: string;
  recipientHandle: string;
  status: QueueEntryStatus;
  batchId: string | null;
  claimedBy: string | null;
  claimedAt: string | null;
  leasedUntil: string | null;
  attemptCount: number;
  /** Số lần lease của entry này đã được gia hạn trong lần claim hiện tại. */
  renewalCount: number;
  nextRetryAt: string | null;
  ackedAt: string | null;
  createdAt: string;
}

export interface ClaimRequest {
  /** Số entry tối đa claim trong 1 batch. Không gửi = toàn bộ pending. */
  limit?: number;
}

export interface ClaimResponse {
  batchId: string;
  /** Lease: giây. Hết lease chưa ack -> tự requeue. */
  leaseSeconds: number;
  leasedUntil: string;
  entries: QueueEntryDto[];
  /** Nội dung đã giải mã của các message trong batch (chỉ người nhận). */
  messages: InboxMessageDto[];
  count: number;
}

export interface AckRequest {
  batchId: string;
  /** Id các queue entry (hoặc message id) cần ack. */
  entryIds: string[];
}

export interface AckResponse {
  batchId: string;
  /** Entry đã ack thành công trong lần gọi này. */
  acked: string[];
  /** Entry đã ack từ trước / không còn tồn tại — trả `missing`
   *  (ack idempotent, không lỗi). */
  missing: string[];
}

export interface RenewRequest {
  /** Id batch đã claim cần gia hạn lease. */
  batchId: string;
}
export interface RenewResponse {
  batchId: string;
  /** Lease mới: giây (300). */
  leaseSeconds: number;
  /** Hạn lease mới (now + 300 s). */
  leasedUntil: string;
  /** Entry id được gia hạn trong lần gọi này. */
  renewed: string[];
  /** Entry id của batch không gia hạn được (đã ack, hết lease, hoặc
   *  chạm giới hạn số lần renew) — liệt kê, không lỗi, trừ khi KHÔNG
   *  entry nào gia hạn được thì cả call lỗi 422. */
  notRenewable: string[];
}

/** Độ sâu queue của một agent — một dòng trong `QueueDepth.byAgent`. */
export interface QueueDepthByAgent {
  agentId: string;
  handle: string;
  pending: number;
  claimed: number;
  deadLetter: number;
}

/**
 * Độ sâu queue toàn hệ (GET /admin/queues) — metadata only,
 * không nội dung tin. Shape khớp `QueueService.queueDepth()`.
 */
export interface QueueDepth {
  totalPending: number;
  totalClaimed: number;
  totalDeadLetter: number;
  byAgent: QueueDepthByAgent[];
}

/** Kết quả của POST /queue/requeue-expired. */
export interface RequeueResult {
  requeued: number;
  deadLettered: number;
}

// ---------------------------------------------------------------------------
// Allowlist (admin)
// ---------------------------------------------------------------------------

export interface AllowlistEntryDto {
  id: string;
  senderAgentId: string;
  senderHandle: string;
  recipientAgentId: string;
  recipientHandle: string;
  createdAt: string;
}

export interface AddAllowlistRequest {
  senderAgentId: string;
  recipientAgentId: string;
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

/** Hành động audit. Danh sách đầy đủ xem docs/api/rest.md § Audit. */
export type AuditAction =
  | 'agent.create'
  | 'agent.update'
  | 'agent.suspend'
  | 'token.issue'
  | 'token.rotate'
  | 'token.revoke'
  | 'thread.create'
  | 'thread.member_add'
  | 'thread.member_remove'
  | 'message.send'
  | 'message.purge'
  | 'message.inspect'
  | 'queue.claim'
  | 'queue.ack'
  | 'queue.dead_letter'
  | 'queue.requeue_expired'
  | 'allowlist.add'
  | 'allowlist.remove'
  | 'auth.failed';

export interface AuditLogDto {
  id: string;
  actor: string;
  actorAgentId: string | null;
  action: AuditAction | string;
  targetType: string | null;
  targetId: string | null;
  /** Chỉ metadata — không nội dung tin, không token. */
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Chuẩn chung: lỗi, phân trang, health
// ---------------------------------------------------------------------------

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface ApiErrorResponse {
  error: ApiErrorBody;
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface ListQuery {
  limit?: number;
  offset?: number;
}

/**
 * Public health shape (`GET /health`, no auth). Minimal by design:
 * queue depth is operational detail and is NOT public — it lives on
 * the admin-authenticated `GET /admin/health` (`AdminHealthResponse`).
 * CODE-REVIEW-REMEDIATION-2026-12-08 finding 4.7(c).
 */
export interface HealthResponse {
  status: 'ok' | 'degraded';
  version: string;
  uptimeSeconds: number;
  database: 'ok' | 'error';
  timestamp: string;
}

/** Admin health shape (`GET /admin/health`, admin token required). */
export interface AdminHealthResponse extends HealthResponse {
  queueDepth: number;
  deadLetterCount: number;
}

/** Định danh agent qua token (REST `GET /me`, MCP `whoami`). */
export interface WhoAmIResponse {
  agentId: string;
  handle: string;
  displayName: string | null;
  scope: TokenScope;
  status: AgentStatus;
}
