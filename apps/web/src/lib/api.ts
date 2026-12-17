/**
 * Typed fetch client for the KANSO Relay REST API (M4, Worker B).
 *
 * Covers every admin + threads/messages/queue endpoint the M4 dashboard
 * uses, per `docs/api/rest.md`. All shapes come from `@kanso-relay/shared`
 * — no API shape is redefined here.
 *
 * Rules enforced here (rest.md §2–§4):
 * - Standard error shape `{ error: { code, message, details? } }`; the
 *   server never returns a stack trace or message content in an error.
 * - Pagination: `limit` default 50, clamped to `MAX_PAGE_LIMIT` (100);
 *   `offset` default 0.
 * - Auth: `Authorization: Bearer <token>`. The token is supplied by the
 *   caller (from `AuthProvider`, which keeps it in `sessionStorage`);
 *   it is NEVER hardcoded here and NEVER read from a `VITE_*` variable
 *   (a baked-in token would ship in the bundle).
 * - A 401 means the token is missing/expired/revoked: the client calls
 *   the optional `onUnauthorized` hook so the app can return to the
 *   login screen instead of showing a stale dashboard.
 * - Break-glass (`POST /admin/messages/:id/purge|inspect`) is deliberately
 *   NOT in this client: it needs per-instance Owner approval and is not
 *   part of M4. The dashboard shows message metadata only.
 */

import type {
  AckRequest,
  AckResponse,
  AddAllowlistRequest,
  AgentDto,
  AgentTokenDto,
  AllowlistEntryDto,
  ApiErrorBody,
  AuditLogDto,
  ClaimRequest,
  ClaimResponse,
  CreateAgentRequest,
  HealthResponse,
  IssueTokenRequest,
  ListQuery,
  MessageDto,
  MessageStatus,
  PaginatedResponse,
  QueueDepth,
  QueueEntryDto,
  QueueEntryStatus,
  RenewRequest,
  RenewResponse,
  RotateTokenResponse,
  RequeueResult,
  ThreadDto,
  ThreadKind,
  TokenIssueResponse,
  TokenScope,
  UpdateAgentRequest,
  WhoAmIResponse,
} from '@kanso-relay/shared';
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '@kanso-relay/shared';

/** Error codes from rest.md §3 (plus a client-side fallback). */
export type RelayErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'DUPLICATE_REQUEST'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR'
  | 'NETWORK_ERROR';

/** HTTP status the server uses for each Relay error code (rest.md §3). */
const STATUS_TO_CODE: Record<number, RelayErrorCode> = {
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'DUPLICATE_REQUEST',
  422: 'VALIDATION_ERROR',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
};

/** Thrown by every client method when the request does not succeed. */
export class ApiError extends Error {
  readonly code: RelayErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: RelayErrorCode,
    status: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }

  /** True when the token is missing/expired/revoked (rest.md §2). */
  get isUnauthorized(): boolean {
    return this.status === 401;
  }

  /** True when the server rate-limited this agent (60 req/min, §2). */
  get isRateLimited(): boolean {
    return this.status === 429;
  }
}

/** Human-readable fallback for an error the server did not describe. */
export function describeApiError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return 'Unknown error';
}

/** Base URL from `VITE_API_URL` ('' in dev — the Vite proxy handles it). */
function readViteApiUrl(): string {
  try {
    return import.meta.env.VITE_API_URL ?? '';
  } catch {
    return '';
  }
}

export interface RelayApiClientOptions {
  /** Base URL of the API. Defaults to `VITE_API_URL` ('' in dev: the
   *  Vite proxy forwards same-origin calls to localhost:3000). */
  baseUrl?: string;
  /** Called on a 401 so the app can drop the session and show login. */
  onUnauthorized?: () => void;
  /** Fetch implementation (defaults to the global one; injectable for tests). */
  fetchImpl?: typeof fetch;
}

export interface ThreadListQuery extends ListQuery {
  kind?: ThreadKind;
}

export interface MessageListQuery extends ListQuery {
  status?: MessageStatus;
}

export interface QueueListQuery extends ListQuery {
  status?: QueueEntryStatus;
}

export interface AgentListQuery extends ListQuery {
  status?: 'active' | 'suspended';
}

export interface AuditLogQuery extends ListQuery {
  actor?: string;
  action?: string;
  targetType?: string;
  targetId?: string;
  from?: string;
  to?: string;
}

export interface ViewerTokenDto { id:string; agentId:string; handle:string; tokenPrefix:string; revokedAt:string|null; expiresAt:string|null; lastUsedAt:string|null; createdAt:string }
export interface IssuedViewerTokenDto extends ViewerTokenDto { token:string }
export interface ViewerGrantDto { id:string; viewerTokenId:string; threadId:string; grantedByAgentId:string; reason:string; expiresAt:string|null; revokedAt:string|null; createdAt:string }

export interface AllowlistQuery extends ListQuery {
  senderAgentId?: string;
}

/** Clamp a page size to the contract: 1..MAX_PAGE_LIMIT (rest.md §4). */
export function normalizeLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_PAGE_LIMIT;
  return Math.min(Math.max(Math.floor(limit), 1), MAX_PAGE_LIMIT);
}

function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : '';
}

function paginationParams(query: ListQuery = {}): Record<string, number> {
  return {
    limit: normalizeLimit(query.limit),
    offset: Math.max(Math.floor(query.offset ?? 0), 0),
  };
}

export class RelayApiClient {
  protected readonly baseUrl: string;
  protected readonly onUnauthorized?: () => void;
  protected readonly fetchImpl: typeof fetch;
  protected token: string | null = null;

  constructor(options: RelayApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? readViteApiUrl()).replace(/\/$/, '');
    this.onUnauthorized = options.onUnauthorized;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  /** Set (or clear, with `null`) the Bearer token for later calls. */
  setToken(token: string | null): void {
    this.token = token;
  }

  get hasToken(): boolean {
    return this.token !== null && this.token !== '';
  }

  async request<T>(
    path: string,
    init: RequestInit = {},
  ): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set('Content-Type', 'application/json');
    if (this.token) headers.set('Authorization', `Bearer ${this.token}`);

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        headers,
      });
    } catch (err) {
      throw new ApiError(
        'NETWORK_ERROR',
        0,
        err instanceof Error
          ? `Cannot reach the relay API: ${err.message}`
          : 'Cannot reach the relay API',
      );
    }

    if (res.status === 401) {
      this.onUnauthorized?.();
    }

    if (!res.ok) {
      throw await this.toApiError(res);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  protected async toApiError(res: Response): Promise<ApiError> {
    let body: ApiErrorBody | null = null;
    try {
      const parsed: unknown = JSON.parse(await res.text());
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        'error' in parsed &&
        typeof (parsed as { error: unknown }).error === 'object'
      ) {
        body = (parsed as { error: ApiErrorBody }).error;
      }
    } catch {
      // Non-JSON error body: fall through to the status-based code.
    }
    const code: RelayErrorCode =
      (body?.code as RelayErrorCode | undefined) ??
      STATUS_TO_CODE[res.status] ??
      'INTERNAL_ERROR';
    return new ApiError(
      code,
      res.status,
      body?.message ?? `Request failed with HTTP ${res.status}`,
      body?.details,
    );
  }

  // ---- Health & identity (no admin scope needed) -----------------------

  /** GET /health — no auth. */
  getHealth(): Promise<HealthResponse> {
    return this.request<HealthResponse>('/health');
  }

  /** GET /me — who the current token belongs to. */
  getMe(): Promise<WhoAmIResponse> {
    return this.request<WhoAmIResponse>('/me');
  }

  // ---- Admin: agents & tokens (rest.md §5.3–§5.4) -----------------------

  listAgents(query: AgentListQuery = {}): Promise<PaginatedResponse<AgentDto>> {
    return this.request<PaginatedResponse<AgentDto>>(
      `/admin/agents${buildQuery({
        ...paginationParams(query),
        status: query.status,
      })}`,
    );
  }

  getAgent(id: string): Promise<AgentDto> {
    return this.request<AgentDto>(`/admin/agents/${encodeURIComponent(id)}`);
  }

  createAgent(body: CreateAgentRequest): Promise<AgentDto> {
    return this.request<AgentDto>('/admin/agents', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  updateAgent(id: string, body: UpdateAgentRequest): Promise<AgentDto> {
    return this.request<AgentDto>(`/admin/agents/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  listAgentTokens(
    agentId: string,
    query: ListQuery = {},
  ): Promise<PaginatedResponse<AgentTokenDto>> {
    return this.request<PaginatedResponse<AgentTokenDto>>(
      `/admin/agents/${encodeURIComponent(agentId)}/tokens${buildQuery(
        paginationParams(query),
      )}`,
    );
  }

  /** The returned plaintext token is shown exactly once — save it now. */
  issueToken(agentId: string, body: IssueTokenRequest): Promise<TokenIssueResponse> {
    return this.request<TokenIssueResponse>(
      `/admin/agents/${encodeURIComponent(agentId)}/tokens`,
      { method: 'POST', body: JSON.stringify(body) },
    );
  }

  rotateToken(tokenId: string): Promise<RotateTokenResponse> {
    return this.request<RotateTokenResponse>(
      `/admin/tokens/${encodeURIComponent(tokenId)}/rotate`,
      { method: 'POST' },
    );
  }

  revokeToken(tokenId: string): Promise<AgentTokenDto> {
    return this.request<AgentTokenDto>(
      `/admin/tokens/${encodeURIComponent(tokenId)}/revoke`,
      { method: 'POST' },
    );
  }

  // ---- Owner-only Monitor viewer tokens/grants (M8.5 slice 6a) ----
  // Backend OwnerGuard enforces Owner-only; no Admin delegation (6b off).
  listViewerTokens(agentId:string):Promise<ViewerTokenDto[]>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(agentId)}`)}
  issueViewerToken(agentId:string,expiresAt?:string):Promise<IssuedViewerTokenDto>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(agentId)}`,{method:'POST',body:JSON.stringify(expiresAt?{expiresAt}:{})})}
  revokeViewerToken(tokenId:string):Promise<ViewerTokenDto>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(tokenId)}/revoke`,{method:'POST'})}
  listViewerGrants(tokenId:string):Promise<ViewerGrantDto[]>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(tokenId)}/grants`)}
  grantViewerThread(tokenId:string,body:{threadId:string;reason:string;expiresAt?:string}):Promise<ViewerGrantDto>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(tokenId)}/grants`,{method:'POST',body:JSON.stringify(body)})}
  revokeViewerGrant(tokenId:string,threadId:string,reason:string):Promise<ViewerGrantDto>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(tokenId)}/grants/${encodeURIComponent(threadId)}/revoke`,{method:'PATCH',body:JSON.stringify({reason})})}

  // ---- Threads & messages (rest.md §5.5–§5.6, metadata only) -----------
  // Agent view: membership-scoped — an agent only ever sees threads
  // it belongs to. The dashboard signs in with an admin token, so it
  // uses the admin view below (rest.md §5.5, M5/ADR-0013) instead.

  listThreads(query: ThreadListQuery = {}): Promise<PaginatedResponse<ThreadDto>> {
    return this.request<PaginatedResponse<ThreadDto>>(
      `/threads${buildQuery({ ...paginationParams(query), kind: query.kind })}`,
    );
  }

  getThread(id: string): Promise<ThreadDto> {
    return this.request<ThreadDto>(`/threads/${encodeURIComponent(id)}`);
  }

  /**
   * Admin thread list (rest.md §5.5, M5/ADR-0013): metadata of EVERY
   * thread, no membership required. Admin scope only; a messaging
   * token gets 403. Metadata only — never content.
   */
  listAdminThreads(query: ThreadListQuery = {}): Promise<PaginatedResponse<ThreadDto>> {
    return this.request<PaginatedResponse<ThreadDto>>(
      `/admin/threads${buildQuery({ ...paginationParams(query), kind: query.kind })}`,
    );
  }

  /** Admin single-thread metadata (rest.md §5.5, M5/ADR-0013). */
  getAdminThread(id: string): Promise<ThreadDto> {
    return this.request<ThreadDto>(`/admin/threads/${encodeURIComponent(id)}`);
  }

  /**
   * Admin message metadata in a thread (rest.md §5.5, M5/ADR-0013):
   * metadata only, no membership required, never content.
   */
  listAdminThreadMessages(
    threadId: string,
    query: MessageListQuery = {},
  ): Promise<PaginatedResponse<MessageDto>> {
    return this.request<PaginatedResponse<MessageDto>>(
      `/admin/threads/${encodeURIComponent(threadId)}/messages${buildQuery({
        ...paginationParams(query),
        status: query.status,
      })}`,
    );
  }

  /** Metadata only: id, sender, status, contentSizeBytes, timestamps. */
  listThreadMessages(
    threadId: string,
    query: MessageListQuery = {},
  ): Promise<PaginatedResponse<MessageDto>> {
    return this.request<PaginatedResponse<MessageDto>>(
      `/threads/${encodeURIComponent(threadId)}/messages${buildQuery({
        ...paginationParams(query),
        status: query.status,
      })}`,
    );
  }

  /** Metadata of one message — never its content (rest.md §5.6). */
  getMessage(id: string): Promise<MessageDto> {
    return this.request<MessageDto>(`/messages/${encodeURIComponent(id)}`);
  }

  // ---- Queue: own mailbox + admin depth (rest.md §5.7) -----------------

  listQueue(query: QueueListQuery = {}): Promise<PaginatedResponse<QueueEntryDto>> {
    return this.request<PaginatedResponse<QueueEntryDto>>(
      `/queue${buildQuery({ ...paginationParams(query), status: query.status })}`,
    );
  }

  claimQueue(body: ClaimRequest = {}): Promise<ClaimResponse> {
    return this.request<ClaimResponse>('/queue/claim', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  ackQueue(body: AckRequest): Promise<AckResponse> {
    return this.request<AckResponse>('/queue/ack', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  renewQueue(body: RenewRequest): Promise<RenewResponse> {
    return this.request<RenewResponse>('/queue/renew', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /**
   * POST /queue/requeue-expired — returns expired leases to pending;
   * entries past MAX_QUEUE_ATTEMPTS (5) become dead-letter.
   */
  requeueExpired(): Promise<RequeueResult> {
    return this.request<RequeueResult>('/queue/requeue-expired', {
      method: 'POST',
    });
  }

  /** GET /admin/queues — system-wide depth + per-agent breakdown. */
  getQueueDepth(): Promise<QueueDepth> {
    return this.request<QueueDepth>('/admin/queues');
  }

  /** GET /admin/queues/dead-letter — metadata only, no content. */
  listDeadLetter(query: ListQuery = {}): Promise<PaginatedResponse<QueueEntryDto>> {
    return this.request<PaginatedResponse<QueueEntryDto>>(
      `/admin/queues/dead-letter${buildQuery(paginationParams(query))}`,
    );
  }

  // ---- Admin: audit log & allowlist (rest.md §5.9–§5.10) ---------------

  listAuditLogs(query: AuditLogQuery = {}): Promise<PaginatedResponse<AuditLogDto>> {
    const { limit, offset, ...rest } = query;
    return this.request<PaginatedResponse<AuditLogDto>>(
      `/admin/audit-logs${buildQuery({
        ...paginationParams({ limit, offset }),
        ...rest,
      })}`,
    );
  }

  listAllowlist(query: AllowlistQuery = {}): Promise<PaginatedResponse<AllowlistEntryDto>> {
    const { limit, offset, ...rest } = query;
    return this.request<PaginatedResponse<AllowlistEntryDto>>(
      `/admin/allowlist${buildQuery({
        ...paginationParams({ limit, offset }),
        ...rest,
      })}`,
    );
  }

  addAllowlist(body: AddAllowlistRequest): Promise<AllowlistEntryDto> {
    return this.request<AllowlistEntryDto>('/admin/allowlist', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  removeAllowlist(
    senderId: string,
    recipientId: string,
  ): Promise<{ removed: boolean }> {
    return this.request<{ removed: boolean }>(
      `/admin/allowlist/${encodeURIComponent(senderId)}/${encodeURIComponent(recipientId)}`,
      { method: 'DELETE' },
    );
  }

  /** Issue an admin-scoped token (scope 'admin'); see `issueToken`. */
  issueAdminToken(
    agentId: string,
    body: Omit<IssueTokenRequest, 'scope'> = {},
  ): Promise<TokenIssueResponse> {
    return this.issueToken(agentId, { ...body, scope: 'admin' as TokenScope });
  }
}

/** Base URL the client uses when no explicit one is given (dev: '' — Vite proxy). */
export function getApiBaseUrl(): string {
  return readViteApiUrl().replace(/\/$/, '');
}
