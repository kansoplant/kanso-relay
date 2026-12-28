import type {
  MessageContentFormat,
  MessageStatus,
  QueueEntryStatus,
} from './identity-types';
import type { JsonValue, MessagePart } from './message-envelope.types';
import type { MessageDecisionDto } from './decision-card';


/**
 * Metadata của message — KHÔNG chứa nội dung. Đây là shape trả về cho
 * list/get message và dashboard. Nội dung giải mã chỉ có trong
 * `InboxMessageDto` (trả cho đúng người nhận).
 */
export interface MessageDto {
  id: string;
  threadId: string;
  /** Server-stamped thread kind (ADR-0031); clients cannot declare it. */
  threadKind: 'dm' | 'group';
  /** Unified sender principal (ADR-0033). */
  sender: import('./principal-types').PrincipalDto;
  senderAgentId: string | null;
  senderHandle: string | null;
  senderUserId: string | null;
  status: MessageStatus;
  /** Kích thước plaintext (byte) — metadata, không phải nội dung. */
  contentSizeBytes: number;
  contentFormat: MessageContentFormat;
  contentSchemaVersion: number | null;
  correlationId: string | null;
  replyToMessageId: string | null;
  createdAt: string;
  ackedAt: string | null;
  /**
   * Decision-card state for the viewer, present only on a
   * `decision_request` message read through an authorised timeline /
   * inbox projection. Never present on admin metadata projections.
   */
  decision?: MessageDecisionDto;
  /** Null = shared conversation retention (human-participant thread);
   *  agent queue TTL never deletes such a message (ADR-0033). */
  expiresAt: string | null;
}

export type MessageDisposition = 'quarantined' | 'rejected';
export type DispositionReasonCode = 'untrusted_sender';

/** Metadata-only disposition reported by a recipient adapter (ADR-0031). */
export interface MessageDispositionDto {
  messageId: string;
  recipientAgentId: string;
  recipientHandle: string;
  /**
   * Recipient display name for the Monitor label (real name
   * instead of `@handle`); `null` when unset. Travels only
   * where the disposition itself travels: the Monitor
   * projection and the recipient's own report response.
   */
  recipientDisplayName?: string | null;
  disposition: MessageDisposition;
  reasonCode: DispositionReasonCode;
  recordedAt: string;
  duplicate: boolean;
}

export interface ReportDispositionRequest {
  disposition: MessageDisposition;
  reasonCode: DispositionReasonCode;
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
  expiresAt: string | null;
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
