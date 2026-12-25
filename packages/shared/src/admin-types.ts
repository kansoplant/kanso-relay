import type { AgentStatus, IdentityScope } from './identity-types';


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
  title: string | null;
  scope: IdentityScope;
  status: AgentStatus;
}
