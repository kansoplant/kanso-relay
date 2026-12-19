/** Strict DTO parsing for Slice 3 member/grant administration. */
import { HttpStatus } from '@nestjs/common';
import { isUuid } from '../common/validation';
import type { OrganizationRole } from './identity.types';
import { InviteError } from './invite.types';

function validation(field: string, message: string): InviteError {
  return new InviteError(HttpStatus.UNPROCESSABLE_ENTITY, 'validation_error',
    message, { field });
}
function asRecord(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw validation('body', 'Request body must be a JSON object');
  }
  return body as Record<string, unknown>;
}
function rejectUnknown(body: Record<string, unknown>, allowed: string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw validation(key, `Unknown field: ${key}`);
  }
}

export function parseReason(value: unknown, required = true): string | null {
  if (value === undefined || value === null) {
    if (required) throw validation('reason', 'reason is required');
    return null;
  }
  if (typeof value !== 'string') throw validation('reason', 'reason must be text');
  const reason = value.trim();
  if (reason.length < 8 || reason.length > 500) {
    throw validation('reason', 'reason must be 8-500 characters');
  }
  return reason;
}

export function parseGrantExpiry(value: unknown, now: Date): Date {
  if (typeof value !== 'string') {
    throw validation('expiresAt', 'expiresAt is required');
  }
  const date = new Date(value);
  const max = now.getTime() + 365 * 24 * 3600 * 1000;
  if (Number.isNaN(date.getTime()) || date.getTime() <= now.getTime() ||
      date.getTime() > max) {
    throw validation('expiresAt', 'expiresAt must be within the next year');
  }
  return date;
}

export interface CreateGrantDto {
  threadId: string;
  reason: string;
  expiresAt: Date;
}
export function parseCreateGrant(body: unknown, now: Date): CreateGrantDto {
  const record = asRecord(body);
  rejectUnknown(record, ['threadId', 'reason', 'expiresAt']);
  if (!isUuid(record.threadId)) throw validation('threadId', 'threadId must be a UUID');
  return {
    threadId: record.threadId,
    reason: parseReason(record.reason)!,
    expiresAt: parseGrantExpiry(record.expiresAt, now),
  };
}

export interface RevokeGrantDto {
  reason: string;
  acknowledgeLastGrant: boolean;
}
export function parseRevokeGrant(body: unknown): RevokeGrantDto {
  const record = body === undefined || body === null ? {} : asRecord(body);
  rejectUnknown(record, ['reason', 'acknowledgeLastGrant']);
  if (record.acknowledgeLastGrant !== undefined &&
      typeof record.acknowledgeLastGrant !== 'boolean') {
    throw validation('acknowledgeLastGrant', 'acknowledgeLastGrant must be boolean');
  }
  return {
    reason: parseReason(record.reason)!,
    acknowledgeLastGrant: record.acknowledgeLastGrant === true,
  };
}

export function parseRoleChange(body: unknown): {
  role: Exclude<OrganizationRole, 'owner'>;
  reason: string | null;
} {
  const record = asRecord(body);
  rejectUnknown(record, ['role', 'reason']);
  if (record.role === 'owner') {
    throw new InviteError(HttpStatus.FORBIDDEN, 'role_forbidden',
      'Owner role is never assigned from a client');
  }
  if (!['admin', 'participant', 'monitor'].includes(record.role as string)) {
    throw validation('role', 'role must be admin, participant or monitor');
  }
  return {
    role: record.role as Exclude<OrganizationRole, 'owner'>,
    reason: parseReason(record.reason, false),
  };
}

export function parseReasonBody(body: unknown): { reason: string | null } {
  const record = body === undefined || body === null ? {} : asRecord(body);
  rejectUnknown(record, ['reason']);
  return { reason: parseReason(record.reason, false) };
}

export interface ThreadPickerQuery {
  query: string;
  kind: 'dm' | 'group' | null;
  limit: number;
  offset: number;
}
export function parseThreadPickerQuery(
  raw: Record<string, string | undefined>,
): ThreadPickerQuery {
  const query = (raw.query ?? '').trim();
  if (query.length > 120) throw validation('query', 'query is too long');
  let kind: ThreadPickerQuery['kind'] = null;
  if (raw.kind !== undefined && raw.kind !== 'all') {
    if (raw.kind !== 'dm' && raw.kind !== 'group') {
      throw validation('kind', 'kind must be dm, group or all');
    }
    kind = raw.kind;
  }
  const limit = raw.limit === undefined ? 20 : Number(raw.limit);
  const offset = raw.offset === undefined ? 0 : Number(raw.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw validation('limit', 'limit must be 1-50');
  }
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000) {
    throw validation('offset', 'offset is invalid');
  }
  return { query, kind, limit, offset };
}
