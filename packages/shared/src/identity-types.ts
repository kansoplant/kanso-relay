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

// ---------------------------------------------------------------------------
// Enums — khớp với enum Postgres trong migration Init (20261207210000)
// ---------------------------------------------------------------------------

/** Trạng thái agent. Xem `agent.entity.ts`. */
export type AgentStatus = 'active' | 'suspended';

/** Phạm vi token. Xem `agent-token.entity.ts`. */
export type TokenScope = 'messaging' | 'admin';
/** Scope returned by GET /me; viewer credentials are stored separately. */
export type IdentityScope = TokenScope | 'viewer';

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
  /** Chức danh, hiện ở dòng phụ dưới tên; null khi chưa đặt. */
  title: string | null;
  status: AgentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAgentRequest {
  /** Handle duy nhất, slug chữ thường, vd `muse-peter`. */
  handle: string;
  displayName?: string;
  title?: string | null;
}

export interface UpdateAgentRequest {
  displayName?: string;
  /** `null` hoặc chuỗi rỗng xoá chức danh. */
  title?: string | null;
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
  /** Unified principal (ADR-0033); legacy fields below are null for humans. */
  principal: import('./principal-types').PrincipalDto;
  agentId: string | null;
  agentHandle: string | null;
  userId: string | null;
  /**
   * Friendly display name (M8.6 PR2). Projected ONLY on participant /
   * granted-viewer responses; admin metadata-only responses omit the
   * field entirely. `null` when the agent has no display name.
   */
  agentDisplayName?: string | null;
  /** Job title, projected with `agentDisplayName` only. */
  agentTitle?: string | null;
  joinedAt: string;
}

export interface ThreadDto {
  id: string;
  kind: ThreadKind;
  createdByAgentId: string | null;
  createdBy: import('./principal-types').PrincipalDto | null;
  /** True when any member is human (Monitor owner-default must not open it). */
  hasHumanParticipant: boolean;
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
