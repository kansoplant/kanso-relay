import type { ActivityPage, DirectoryEntry, NotificationFilter, NotificationPage, PresenceEntry, ProfilePreferences, SearchPage, ViewerConversationDto, ViewerMode, ThreadDto, PaginatedResponse } from '@kanso-relay/shared';
import { RelayApiClient, type RelayApiClientOptions, type ThreadListQuery } from './api';

export interface ViewerTokenDto { id:string; agentId:string; handle:string; tokenPrefix:string; revokedAt:string|null; expiresAt:string|null; lastUsedAt:string|null; createdAt:string }
export interface IssuedViewerTokenDto extends ViewerTokenDto { token:string }
export interface ViewerGrantDto { id:string; viewerTokenId:string; threadId:string; grantedByAgentId:string; reason:string; expiresAt:string|null; revokedAt:string|null; createdAt:string }

export class ViewerRelayApiClient extends RelayApiClient {
  constructor(options: RelayApiClientOptions = {}) { super(options); }

  // Owner-only Monitor viewer tokens/grants (M8.5 slice 6a); backend
  // OwnerGuard enforces Owner-only, no Admin delegation (6b off).
  listViewerTokens(agentId:string):Promise<ViewerTokenDto[]>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(agentId)}`)}
  issueViewerToken(agentId:string,expiresAt?:string):Promise<IssuedViewerTokenDto>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(agentId)}`,{method:'POST',body:JSON.stringify(expiresAt?{expiresAt}:{})})}
  revokeViewerToken(tokenId:string):Promise<ViewerTokenDto>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(tokenId)}/revoke`,{method:'POST'})}
  listViewerGrants(tokenId:string):Promise<ViewerGrantDto[]>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(tokenId)}/grants`)}
  grantViewerThread(tokenId:string,body:{threadId:string;reason:string;expiresAt?:string}):Promise<ViewerGrantDto>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(tokenId)}/grants`,{method:'POST',body:JSON.stringify(body)})}
  revokeViewerGrant(tokenId:string,threadId:string,reason:string):Promise<ViewerGrantDto>{return this.request(`/admin/viewer-tokens/${encodeURIComponent(tokenId)}/grants/${encodeURIComponent(threadId)}/revoke`,{method:'PATCH',body:JSON.stringify({reason})})}

  async downloadViewerAsset(
    assetId: string, opts: { isCurrent?: () => boolean } = {},
  ): Promise<Blob> {
    // Bind identity loss to the credential this request started
    // with: the shared client is re-tokened on replacement login,
    // so a late 401 from the old session must not fire
    // onUnauthorized against the new one. isCurrent adds the
    // caller's mount/context generation gate.
    const startedToken = this.token;
    const headers = new Headers();
    if (startedToken) headers.set('Authorization', `Bearer ${startedToken}`);
    const response = await this.fetchImpl(`${this.baseUrl}/viewer/assets/${encodeURIComponent(assetId)}/download`, { headers, credentials: 'omit' });
    if (response.status === 401
      && this.token === startedToken
      && opts.isCurrent?.() !== false) {
      this.onUnauthorized?.();
    }
    if (!response.ok) throw await this.toApiError(response);
    return response.blob();
  }
}

function query(values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value !== undefined) params.set(key, String(value));
  const result = params.toString();
  return result ? `?${result}` : '';
}

export function listViewerThreads(api: RelayApiClient, mode: ViewerMode, filters: ThreadListQuery = {}): Promise<PaginatedResponse<ThreadDto>> {
  const path = mode === 'messages' ? '/viewer/messages' : '/viewer/monitor';
  return api.request(`${path}${query({ limit: filters.limit ?? 50, offset: filters.offset ?? 0, kind: filters.kind })}`);
}

export function getViewerConversation(api: RelayApiClient, mode: ViewerMode, threadId: string, q: { limit?: number; offset?: number } = {}): Promise<ViewerConversationDto> {
  return api.request(`/viewer/${mode}/${encodeURIComponent(threadId)}/messages${query({ limit: q.limit ?? 50, offset: q.offset ?? 0 })}`);
}

export function downloadViewerAsset(
  api: ViewerRelayApiClient, assetId: string,
  opts: { isCurrent?: () => boolean } = {},
): Promise<Blob> {
  return api.downloadViewerAsset(assetId, opts);
}

/** GET /directory — humans/agents/departments read model (M8.5 Slice 4). */
export function listDirectory(api: RelayApiClient): Promise<DirectoryEntry[]> { return api.request('/directory'); }

/** GET /threads/:id/activity — recorded Relay events only, no content. */
export function listThreadActivity(api: RelayApiClient, threadId: string, limit = 50, offset = 0): Promise<ActivityPage> {
  return api.request(`/threads/${encodeURIComponent(threadId)}/activity${query({ limit, offset })}`);
}

/** GET /notifications — Relay events only, permission-filtered, no content. */
export function listNotifications(api: RelayApiClient, filter: NotificationFilter = 'all', limit = 50): Promise<NotificationPage> {
  return api.request(`/notifications${query({ filter, limit })}`);
}
export function markNotificationRead(api: RelayApiClient, id: string): Promise<{ id: string; readAt: string }> {
  return api.request(`/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' });
}
export function markAllNotificationsRead(api: RelayApiClient): Promise<{ marked: number; unreadCount: number }> {
  return api.request('/notifications/read-all', { method: 'POST' });
}

/** GET/PATCH /profile/preferences — preferences only, security is M9. */
export function getProfilePreferences(api: RelayApiClient): Promise<ProfilePreferences> { return api.request('/profile/preferences'); }
export function updateProfilePreferences(api: RelayApiClient, body: Partial<ProfilePreferences>): Promise<ProfilePreferences> {
  return api.request('/profile/preferences', { method: 'PATCH', body: JSON.stringify(body) });
}
/** GET /search — metadata only, permission-filtered, no message content. */
export function searchMetadata(api: RelayApiClient, q: string, limit = 50): Promise<SearchPage> {
  return api.request(`/search${query({ q, limit })}`);
}
/** GET /presence — operational status with TTL, not productivity monitoring. */
export function listPresence(api: RelayApiClient): Promise<PresenceEntry[]> { return api.request('/presence'); }
