/**
 * Settings S2 agent/token client (Owner-only, cookie session).
 * The client never sends scope/tenant: the server issues
 * messaging tokens only and derives the tenant from the session.
 * Issued plaintext exists only in the issue/rotate response;
 * callers must clear it from state once saved.
 */
import type { RelayApiClient } from './api';

export type SettingsAgentStatus = 'active' | 'suspended';

export interface SettingsAgent {
  id: string;
  handle: string;
  displayName: string | null;
  title: string | null;
  status: SettingsAgentStatus;
  /** Codes not revoked/expired; locked while the agent is suspended. */
  activeTokenCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface SettingsAgentToken {
  id: string;
  agentId: string;
  tokenPrefix: string;
  scope: 'messaging' | 'admin';
  status: 'active' | 'revoked' | 'expired';
  revokedAt: string | null;
  rotatedAt: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface SettingsIssuedToken {
  token: string;
  tokenId: string;
  agentId: string;
  tokenPrefix: string;
  scope: 'messaging' | 'admin';
  expiresAt: string | null;
  rotatedTokenId?: string;
}

export interface SettingsPage<T> {
  data: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface SettingsAgentsApi {
  listSettingsAgents(page?: {
    limit?: number; offset?: number;
  }): Promise<SettingsPage<SettingsAgent>>;
  createSettingsAgent(body: {
    handle: string; displayName?: string; title?: string;
  }): Promise<SettingsAgent>;
  suspendSettingsAgent(agentId: string): Promise<SettingsAgent>;
  reactivateSettingsAgent(agentId: string): Promise<SettingsAgent>;
  listSettingsAgentTokens(
    agentId: string,
    page?: { limit?: number; offset?: number },
  ): Promise<SettingsPage<SettingsAgentToken>>;
  issueSettingsAgentToken(
    agentId: string,
  ): Promise<SettingsIssuedToken>;
  rotateSettingsAgentToken(
    tokenId: string,
  ): Promise<SettingsIssuedToken>;
  revokeSettingsAgentToken(
    tokenId: string,
  ): Promise<SettingsAgentToken>;
}

/**
 * Every agent, page by page: pickers must offer agent 101+
 * too, so a single first page is never enough. Fails loudly
 * on an empty page before `total` instead of silently
 * truncating the options.
 */
export async function loadAllSettingsAgents(
  list: SettingsAgentsApi['listSettingsAgents'],
): Promise<SettingsAgent[]> {
  const agents: SettingsAgent[] = [];
  const seen = new Set<string>();
  let total = Number.POSITIVE_INFINITY;
  let offset = 0;
  while (offset < total) {
    const page = await list({ limit: 100, offset });
    total = page.total;
    offset += page.data.length;
    if (page.data.length === 0 && offset < total) {
      throw new Error('Danh sách agent tải chưa đủ.');
    }
    for (const agent of page.data) {
      if (!seen.has(agent.id)) {
        seen.add(agent.id);
        agents.push(agent);
      }
    }
  }
  return agents;
}

const enc = encodeURIComponent;
const BASE = '/identity/settings';

export function createSettingsAgentsApi(
  client: RelayApiClient,
): SettingsAgentsApi {
  const call = <T>(path: string, init: RequestInit = {}) =>
    client.request<T>(path, { credentials: 'include', ...init });
  const post = <T>(path: string, body: unknown = {}) => call<T>(path, {
    method: 'POST', body: JSON.stringify(body),
  });
  const pageQuery = (page?: { limit?: number; offset?: number }) => {
    const params = new URLSearchParams();
    params.set('limit', String(page?.limit ?? 50));
    params.set('offset', String(page?.offset ?? 0));
    return params.toString();
  };
  return {
    listSettingsAgents: (page) =>
      call(`${BASE}/agents?${pageQuery(page)}`),
    createSettingsAgent: (body) => post(`${BASE}/agents`, body),
    suspendSettingsAgent: (agentId) =>
      post(`${BASE}/agents/${enc(agentId)}/suspend`),
    reactivateSettingsAgent: (agentId) =>
      post(`${BASE}/agents/${enc(agentId)}/reactivate`),
    listSettingsAgentTokens: (agentId, page) =>
      call(`${BASE}/agents/${enc(agentId)}/tokens?${pageQuery(page)}`),
    issueSettingsAgentToken: (agentId) =>
      post(`${BASE}/agents/${enc(agentId)}/tokens`),
    rotateSettingsAgentToken: (tokenId) =>
      post(`${BASE}/tokens/${enc(tokenId)}/rotate`),
    revokeSettingsAgentToken: (tokenId) =>
      post(`${BASE}/tokens/${enc(tokenId)}/revoke`),
  };
}
