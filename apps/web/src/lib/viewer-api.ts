import type { ViewerConversationDto, ViewerMode, ThreadDto, PaginatedResponse } from '@kanso-relay/shared';
import { RelayApiClient, type RelayApiClientOptions, type ThreadListQuery } from './api';

export class ViewerRelayApiClient extends RelayApiClient {
  constructor(options: RelayApiClientOptions = {}) { super(options); }

  async downloadViewerAsset(assetId: string): Promise<Blob> {
    const headers = new Headers();
    if (this.token) headers.set('Authorization', `Bearer ${this.token}`);
    const response = await this.fetchImpl(`${this.baseUrl}/viewer/assets/${encodeURIComponent(assetId)}/download`, { headers });
    if (response.status === 401) this.onUnauthorized?.();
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

export function getViewerConversation(api: RelayApiClient, mode: ViewerMode, threadId: string): Promise<ViewerConversationDto> {
  return api.request(`/viewer/${mode}/${encodeURIComponent(threadId)}/messages?limit=50&offset=0`);
}

export function downloadViewerAsset(api: ViewerRelayApiClient, assetId: string): Promise<Blob> {
  return api.downloadViewerAsset(assetId);
}
