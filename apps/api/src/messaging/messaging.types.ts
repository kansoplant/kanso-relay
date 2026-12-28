import { UnprocessableEntityException } from '@nestjs/common';
import { MAX_CLAIM_LIMIT } from '@kanso-relay/shared';
import { MessageContentFormat, MessageStatus } from '../database/entities/message.entity';
import { ThreadKind } from '../database/entities/thread.entity';
import type { PrincipalDto } from './principal';
import type { MessageDecisionDto } from '@kanso-relay/shared';

export type { PrincipalDto };

export interface ThreadMemberDto {
  id: string;
  threadId: string;
  principal: PrincipalDto;
  agentId: string | null;
  agentHandle: string | null;
  userId: string | null;
  /** Viewer/participant projection only (M8.6 PR2); omitted for admin. */
  agentDisplayName?: string | null;
  /** Job title, same opt-in projection as `agentDisplayName`. */
  agentTitle?: string | null;
  joinedAt: string;
}

/** Opt-in display-name projection; default off keeps admin metadata-only. */
export interface ThreadDtoOptions {
  includeDisplayNames?: boolean;
}

/** Mirrors `ThreadDto` in `@kanso-relay/shared`. */
export interface ThreadDto {
  id: string;
  kind: ThreadKind;
  createdByAgentId: string | null;
  createdBy: PrincipalDto | null;
  hasHumanParticipant: boolean;
  members: ThreadMemberDto[];
  createdAt: string;
  updatedAt: string;
}

/** Mirrors `MessageDto` in `@kanso-relay/shared` — metadata only, no content. */
export interface MessageDto {
  id: string;
  threadId: string;
  threadKind: ThreadKind;
  sender: PrincipalDto;
  senderAgentId: string | null;
  senderHandle: string | null;
  senderUserId: string | null;
  status: MessageStatus;
  contentSizeBytes: number;
  contentFormat: MessageContentFormat;
  contentSchemaVersion: number | null;
  correlationId: string | null;
  replyToMessageId: string | null;
  createdAt: string;
  ackedAt: string | null;
  expiresAt: string | null;
  /** Decision state for the viewer; absent on admin projections. */
  decision?: MessageDecisionDto;
}

/** Mirrors `SendMessageResponse` in `@kanso-relay/shared`. */
export interface SendMessageResponse {
  messageId: string;
  threadId: string;
  status: MessageStatus;
  duplicate: boolean;
  contentFormat: MessageContentFormat;
  contentSchemaVersion: number | null;
  createdAt: string;
  expiresAt: string | null;
}

export type MessageDispositionKind = 'quarantined' | 'rejected';

/** Mirrors `MessageDispositionDto` in `@kanso-relay/shared`. */
export interface MessageDispositionDto {
  messageId: string;
  recipientAgentId: string;
  recipientHandle: string;
  /** Monitor label name; only where the disposition travels. */
  recipientDisplayName?: string | null;
  disposition: MessageDispositionKind;
  reasonCode: 'untrusted_sender';
  recordedAt: string;
  duplicate: boolean;
}

export interface ListQuery {
  limit?: number;
  offset?: number;
}

export interface ListMessagesQuery extends ListQuery {
  tenantId?: string;
  status?: MessageStatus;
}

export interface Paginated<T> {
  data: T[];
  total: number;
  limit: number;
  offset: number;
}

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

export function toIso(d: Date | string): string;
export function toIso(d: Date | string | null): string | null;
export function toIso(d: Date | string | null): string | null {
  if (!d) return null;
  return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
}


export function normalizePaging(query: ListQuery): { limit: number; offset: number } {
  const limit = query.limit ?? 50;
  const offset = query.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CLAIM_LIMIT) {
    throw new UnprocessableEntityException('limit must be 1..100');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new UnprocessableEntityException('offset must be >= 0');
  }
  return { limit, offset };
}
