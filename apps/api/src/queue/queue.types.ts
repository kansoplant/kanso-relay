import { UnprocessableEntityException } from '@nestjs/common';
import {
  JsonValue,
  MAX_CLAIM_LIMIT,
  MessagePart,
  REQUEUE_BACKOFF_BASE_SECONDS,
  REQUEUE_BACKOFF_MAX_SECONDS,
} from '@kanso-relay/shared';
import { QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { MessageDto } from '../messaging/messaging.service';
import type { ClaimAttemptInfo } from '../delivery/delivery-attempts';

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
  renewalCount: number;
  nextRetryAt: string | null;
  ackedAt: string | null;
  createdAt: string;
  /** S1 attempt binding when claimed under admission_required. */
  deliveryAttempt?: ClaimAttemptInfo | null;
}

/** Mirrors `InboxMessageDto` in `@kanso-relay/shared` — decrypted, recipient only. */
export interface InboxMessageDto extends MessageDto {
  text: string;
  schemaVersion: 1;
  messageId: string;
  parts: MessagePart[];
  extensions: Record<string, JsonValue>;
  contentError?: { code: string };
  queueEntryId: string;
  queueStatus: QueueEntryStatus;
}

/** Mirrors `ClaimResponse` in `@kanso-relay/shared`. */
export interface ClaimResponse {
  batchId: string;
  leaseSeconds: number;
  leasedUntil: string;
  entries: QueueEntryDto[];
  messages: InboxMessageDto[];
  count: number;
}

/** Mirrors `AckResponse` in `@kanso-relay/shared`. */
export interface AckResponse {
  batchId: string;
  acked: string[];
  missing: string[];
}

/** Mirrors `RenewResponse` in `@kanso-relay/shared`. */
export interface RenewResponse {
  batchId: string;
  leaseSeconds: number;
  leasedUntil: string;
  /** Entry ids whose lease was extended in this call. */
  renewed: string[];
  /** Entry ids of the batch that could not be renewed (already acked,
   *  expired, or at the renewal cap) — listed, not an error, unless
   *  NOTHING could be renewed (then the call fails, see `renew`). */
  notRenewable: string[];
}

export interface RequeueResult {
  requeued: number;
  deadLettered: number;
}

export interface QueueDepth {
  totalPending: number;
  totalClaimed: number;
  totalDeadLetter: number;
  byAgent: {
    agentId: string;
    handle: string;
    pending: number;
    claimed: number;
    deadLetter: number;
  }[];
}

/** Passive own-recipient counts for daemon shadow mode (ADR-0041). */
export interface ShadowSummary {
  version: 1;
  senderAgentIds: string[];
  snapshotAt: string;
  counts: { pending: number; claimed: number; deadLetter: number };
}

export interface ListQuery {
  limit?: number;
  offset?: number;
}

export interface ListEntriesQuery extends ListQuery {
  status?: QueueEntryStatus;
}

export interface Paginated<T> {
  data: T[];
  total: number;
  limit: number;
  offset: number;
}

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function toIso(d: Date | string | null): string | null {
  if (!d) return null;
  return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
}

export function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}


export function normalizeClaimLimit(limit?: number): number {
  if (limit === undefined) return MAX_CLAIM_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CLAIM_LIMIT) {
    throw new UnprocessableEntityException(
      `limit must be an integer 1..${MAX_CLAIM_LIMIT}`,
    );
  }
  return limit;
}

export function normalizePaging(query: ListQuery): { limit: number; offset: number } {
  const limit = query.limit ?? 50;
  const offset = query.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new UnprocessableEntityException('limit must be 1..100');
  }
  if (!Number.isInteger(offset) || offset < 0) {
    throw new UnprocessableEntityException('offset must be >= 0');
  }
  return { limit, offset };
}

export function queueBackoffSeconds(attemptCount: number): number {
  const exp = Math.max(0, attemptCount - 1);
  return Math.min(
    REQUEUE_BACKOFF_BASE_SECONDS * 2 ** exp,
    REQUEUE_BACKOFF_MAX_SECONDS,
  );
}
