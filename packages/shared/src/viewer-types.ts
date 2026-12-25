import type { ThreadDto } from './identity-types';
import type { MessageDispositionDto, MessageDto } from './messaging-types';
import type { MessagePart } from './message-envelope.types';
import type { PaginatedResponse } from './admin-types';

/** Content-bearing message shape. Only viewer-scope endpoints return it. */
export interface ViewerMessageDto extends MessageDto {
  parts: MessagePart[];
  contentError?: { code: string };
  /**
   * Sender friendly display name (M8.6 PR2), viewer-scope only.
   * `null` when unset; clients fall back to `@senderHandle`.
   */
  senderDisplayName?: string | null;
  /** Sender job title, viewer-scope only; `null` when unset. */
  senderTitle?: string | null;
  /** Recipient dispositions, Monitor projection only (ADR-0031). */
  dispositions?: MessageDispositionDto[];
}

export type ViewerMode = 'messages' | 'monitor';

export interface ViewerConversationDto {
  thread: ThreadDto;
  mode: ViewerMode;
  messages: PaginatedResponse<ViewerMessageDto>;
}

export interface ViewerTokenDto {
  id: string;
  agentId: string;
  handle: string;
  tokenPrefix: string;
  revokedAt: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface IssueViewerTokenRequest {
  agentId: string;
  expiresAt?: string;
}

export interface IssueViewerTokenResponse extends ViewerTokenDto {
  token: string;
}

export interface ViewerThreadGrantDto {
  id: string;
  viewerTokenId: string;
  threadId: string;
  grantedByAgentId: string | null;
  reason: string;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface CreateViewerThreadGrantRequest {
  threadId: string;
  reason: string;
  expiresAt?: string;
}

export interface RevokeViewerThreadGrantRequest {
  reason: string;
}
