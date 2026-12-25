/**
 * In-memory mock of `RelayApiClient` for web tests (Worker C, M4).
 *
 * Simulated data only: fake UUIDs, token prefixes (`kr_9f2c` — prefix
 * only, never a full token), and a clearly fake one-time token value
 * (`MOCK-ONE-TIME-TOKEN`, not a real `kr_…` token). No real agent
 * messages, no real secrets. The mock records every call in `calls`
 * so integration tests can assert cross-page flows through one shared
 * client.
 */
import type {
  AddAllowlistRequest,
  AgentDto,
  AgentTokenDto,
  AllowlistEntryDto,
  AuditLogDto,
  DirectoryEntry,
  HealthResponse,
  IssueTokenRequest,
  PaginatedResponse,
  RotateTokenResponse,
  ThreadDto,
  TokenIssueResponse,
  WhoAmIResponse,
} from '@kanso-relay/shared';
import type { AllowlistQuery, AuditLogQuery } from '@/lib/api';
import type { ViewerGrantDto, ViewerRelayApiClient, ViewerTokenDto } from '@/lib/viewer-api';

/** Narrow client surface the Security pages need (see their Props). */
export type SecurityApiClient = Pick<
  ViewerRelayApiClient,
  | 'getHealth'
  | 'getMe'
  | 'listAgents'
  | 'listAgentTokens'
  | 'issueToken'
  | 'rotateToken'
  | 'revokeToken'
  | 'listAllowlist'
  | 'addAllowlist'
  | 'removeAllowlist'
  | 'listAuditLogs'
  | 'listAdminThreads'
  | 'listViewerTokens'
  | 'issueViewerToken'
  | 'revokeViewerToken'
  | 'listViewerGrants'
  | 'grantViewerThread'
  | 'revokeViewerGrant'
>;

const AGENT_HANAH: AgentDto = {
  id: '3f8a2c1e-0000-4000-8000-000000000001',
  handle: 'muse-hanah',
  displayName: 'Hanah',
  title: 'Chief Agent',
  status: 'active',
  createdAt: '2026-12-07T14:00:00.000Z',
  updatedAt: '2026-12-07T14:00:00.000Z',
};

const AGENT_PETER: AgentDto = {
  id: '3f8a2c1e-0000-4000-8000-000000000002',
  handle: 'muse-peter',
  displayName: 'Peter',
  title: 'Content Marketing Specialist',
  status: 'active',
  createdAt: '2026-12-07T14:00:00.000Z',
  updatedAt: '2026-12-07T14:00:00.000Z',
};

export const MOCK_AGENTS = [AGENT_HANAH, AGENT_PETER];

export function mockToken(
  overrides: Partial<AgentTokenDto> = {},
): AgentTokenDto {
  return {
    id: '3f8a2c1e-0000-4000-8000-000000000010',
    agentId: AGENT_HANAH.id,
    tokenPrefix: 'kr_9f2c',
    scope: 'messaging',
    revokedAt: null,
    rotatedAt: null,
    expiresAt: null,
    lastUsedAt: null,
    createdAt: '2026-12-07T14:00:00.000Z',
    ...overrides,
  };
}

export function mockAllowlistEntry(
  overrides: Partial<AllowlistEntryDto> = {},
): AllowlistEntryDto {
  return {
    id: '3f8a2c1e-0000-4000-8000-000000000050',
    senderAgentId: AGENT_HANAH.id,
    senderHandle: 'muse-hanah',
    recipientAgentId: AGENT_PETER.id,
    recipientHandle: 'muse-peter',
    createdAt: '2026-12-07T14:00:00.000Z',
    ...overrides,
  };
}

export function mockAuditLog(
  overrides: Partial<AuditLogDto> = {},
): AuditLogDto {
  return {
    id: '3f8a2c1e-0000-4000-8000-000000000060',
    actor: 'muse-hanah',
    actorAgentId: AGENT_HANAH.id,
    action: 'token.issue',
    targetType: 'token',
    targetId: '3f8a2c1e-0000-4000-8000-000000000010',
    metadata: { scope: 'messaging' },
    createdAt: '2026-12-07T14:00:00.000Z',
    ...overrides,
  };
}

function page<T>(data: T[]): PaginatedResponse<T> {
  return { data, total: data.length, limit: 50, offset: 0 };
}

export class MockRelayApiClient implements SecurityApiClient {
  readonly calls: string[] = [];
  tokens: AgentTokenDto[] = [mockToken()];
  allowlist: AllowlistEntryDto[] = [mockAllowlistEntry()];
  auditLogs: AuditLogDto[] = [
    mockAuditLog(),
    mockAuditLog({
      id: '3f8a2c1e-0000-4000-8000-000000000061',
      action: 'allowlist.add',
      targetType: 'allowlist',
      targetId: '3f8a2c1e-0000-4000-8000-000000000050',
      metadata: { senderHandle: 'muse-hanah', recipientHandle: 'muse-peter' },
    }),
  ];
  /** Flip to make the next call throw an ApiError-like error. */
  failNextWith: Error | null = null;
  viewerTokens: ViewerTokenDto[] = [];
  viewerGrants: ViewerGrantDto[] = [];

  private maybeFail() {
    if (this.failNextWith) {
      const err = this.failNextWith;
      this.failNextWith = null;
      throw err;
    }
  }

  async getHealth(): Promise<HealthResponse> {
    this.calls.push('getHealth');
    this.maybeFail();
    return {
      status: 'ok',
      version: '0.1.0',
      uptimeSeconds: 3600,
      database: 'ok',
      timestamp: '2026-12-07T14:00:00.000Z',
    };
  }

  async getMe(): Promise<WhoAmIResponse> {
    this.calls.push('getMe');
    this.maybeFail();
    return {
      agentId: AGENT_HANAH.id,
      handle: 'muse-hanah',
      displayName: 'Hanah',
      title: 'Chief Agent',
      scope: 'admin',
      status: 'active',
    };
  }

  directory: DirectoryEntry[] = [];
  async listDirectory(): Promise<DirectoryEntry[]> { this.calls.push('listDirectory'); this.maybeFail(); return this.directory; }
  async listAgents(): Promise<PaginatedResponse<AgentDto>> {
    this.calls.push('listAgents');
    this.maybeFail();
    return page(MOCK_AGENTS);
  }

  async listAgentTokens(
    agentId: string,
  ): Promise<PaginatedResponse<AgentTokenDto>> {
    this.calls.push(`listAgentTokens:${agentId}`);
    this.maybeFail();
    return page(this.tokens.filter((t) => t.agentId === agentId));
  }

  async issueToken(
    agentId: string,
    req: IssueTokenRequest,
  ): Promise<TokenIssueResponse> {
    this.calls.push(`issueToken:${agentId}`);
    this.maybeFail();
    const issued = mockToken({
      id: '3f8a2c1e-0000-4000-8000-000000000011',
      agentId,
      scope: req.scope ?? 'messaging',
      expiresAt: req.expiresAt ?? null,
    });
    this.tokens.push(issued);
    return {
      token: 'MOCK-ONE-TIME-TOKEN',
      tokenId: issued.id,
      agentId,
      tokenPrefix: issued.tokenPrefix,
      scope: issued.scope,
      expiresAt: issued.expiresAt,
    };
  }

  async rotateToken(tokenId: string): Promise<RotateTokenResponse> {
    this.calls.push(`rotateToken:${tokenId}`);
    this.maybeFail();
    const old = this.tokens.find((t) => t.id === tokenId);
    if (!old) throw new Error('token not found');
    old.revokedAt = '2026-12-08T09:00:00.000Z';
    old.rotatedAt = '2026-12-08T09:00:00.000Z';
    const issued = mockToken({
      id: '3f8a2c1e-0000-4000-8000-000000000012',
      agentId: old.agentId,
      scope: old.scope,
    });
    this.tokens.push(issued);
    return {
      token: 'MOCK-ONE-TIME-TOKEN',
      tokenId: issued.id,
      agentId: issued.agentId,
      tokenPrefix: issued.tokenPrefix,
      scope: issued.scope,
      expiresAt: null,
      rotatedTokenId: tokenId,
    };
  }

  async revokeToken(tokenId: string): Promise<AgentTokenDto> {
    this.calls.push(`revokeToken:${tokenId}`);
    this.maybeFail();
    const token = this.tokens.find((t) => t.id === tokenId);
    if (!token) throw new Error('token not found');
    // Idempotent: revoking an already-revoked token is a no-op.
    token.revokedAt ??= '2026-12-08T09:00:00.000Z';
    return token;
  }

  async listAllowlist(
    q?: AllowlistQuery,
  ): Promise<PaginatedResponse<AllowlistEntryDto>> {
    this.calls.push(
      `listAllowlist:${q?.senderAgentId ?? 'all'}`,
    );
    this.maybeFail();
    const rows = q?.senderAgentId
      ? this.allowlist.filter((e) => e.senderAgentId === q.senderAgentId)
      : this.allowlist;
    return page(rows);
  }

  async addAllowlist(req: AddAllowlistRequest): Promise<AllowlistEntryDto> {
    this.calls.push('addAllowlist');
    this.maybeFail();
    const sender = MOCK_AGENTS.find((a) => a.id === req.senderAgentId);
    const recipient = MOCK_AGENTS.find((a) => a.id === req.recipientAgentId);
    const entry = mockAllowlistEntry({
      id: '3f8a2c1e-0000-4000-8000-000000000051',
      senderAgentId: req.senderAgentId,
      senderHandle: sender?.handle ?? 'unknown',
      recipientAgentId: req.recipientAgentId,
      recipientHandle: recipient?.handle ?? 'unknown',
    });
    this.allowlist.push(entry);
    return entry;
  }

  async removeAllowlist(
    senderAgentId: string,
    recipientAgentId: string,
  ): Promise<{ removed: boolean }> {
    this.calls.push('removeAllowlist');
    this.maybeFail();
    const before = this.allowlist.length;
    this.allowlist = this.allowlist.filter(
      (e) =>
        !(
          e.senderAgentId === senderAgentId &&
          e.recipientAgentId === recipientAgentId
        ),
    );
    return { removed: this.allowlist.length < before };
  }

  async listAuditLogs(
    q?: AuditLogQuery,
  ): Promise<PaginatedResponse<AuditLogDto>> {
    this.calls.push(
      `listAuditLogs:${JSON.stringify({
        actor: q?.actor ?? null,
        action: q?.action ?? null,
        targetType: q?.targetType ?? null,
        from: q?.from ?? null,
        to: q?.to ?? null,
        offset: q?.offset ?? 0,
      })}`,
    );
    this.maybeFail();
    let rows = this.auditLogs;
    if (q?.actor) rows = rows.filter((l) => l.actor.includes(q.actor as string));
    if (q?.action) rows = rows.filter((l) => l.action === q.action);
    if (q?.targetType) rows = rows.filter((l) => l.targetType === q.targetType);
    const offset = q?.offset ?? 0;
    const sliced = rows.slice(offset, offset + (q?.limit ?? 50));
    return { data: sliced, total: rows.length, limit: q?.limit ?? 50, offset };
  }

  async listAdminThreads(): Promise<PaginatedResponse<ThreadDto>> { this.calls.push('listAdminThreads'); return page([]); }
  async listViewerTokens(agentId: string) { this.calls.push(`listViewerTokens:${agentId}`); return this.viewerTokens.filter(t=>t.agentId===agentId); }
  async issueViewerToken(agentId: string) { const t: ViewerTokenDto={id:'viewer-token-1',agentId,handle:'owner-monitor-viewer',tokenPrefix:'kv_mock',revokedAt:null,expiresAt:null,lastUsedAt:null,createdAt:'2026-12-17T00:00:00.000Z'}; this.viewerTokens.push(t); return {...t,token:'MOCK-VIEWER-TOKEN'}; }
  async revokeViewerToken(tokenId: string) { const t=this.viewerTokens.find(x=>x.id===tokenId)!; t.revokedAt='2026-12-17T01:00:00.000Z'; return t; }
  async listViewerGrants(tokenId: string) { return this.viewerGrants.filter(g=>g.viewerTokenId===tokenId); }
  async grantViewerThread(tokenId: string, body:{threadId:string;reason:string;expiresAt?:string}) { const g:ViewerGrantDto={id:'grant-1',viewerTokenId:tokenId,threadId:body.threadId,grantedByAgentId:AGENT_HANAH.id,reason:body.reason,expiresAt:body.expiresAt??null,revokedAt:null,createdAt:'2026-12-17T00:00:00.000Z'}; this.viewerGrants.push(g); return g; }
  async revokeViewerGrant(tokenId: string, threadId: string) { const g=this.viewerGrants.find(x=>x.viewerTokenId===tokenId&&x.threadId===threadId)!; g.revokedAt='2026-12-17T01:00:00.000Z'; return g; }
}
