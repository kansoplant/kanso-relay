/**
 * Settings S2 request parsing + response DTOs. Bodies are strict:
 * the client never chooses tenant, role, status or token scope,
 * so any field outside the allowlist is a 422 naming the field —
 * silently ignoring a smuggled `scope: "admin"` would hide bugs
 * and invite probing. Validation errors keep the caller's input
 * intact on the client (plan §5).
 */
import { HANDLE_PATTERN } from '@kanso-relay/shared';
import { ValidationError } from '../common/errors';
import type {
  SettingsAgentRow, SettingsAgentStatus, SettingsTokenRow,
} from './settings-agents-store';

export interface SettingsAgentDto {
  id: string;
  handle: string;
  displayName: string | null;
  title: string | null;
  status: SettingsAgentStatus;
  activeTokenCount: number;
  createdAt: string;
  updatedAt: string;
}

export type SettingsTokenStatus = 'active' | 'revoked' | 'expired';

export interface SettingsTokenDto {
  id: string;
  agentId: string;
  tokenPrefix: string;
  scope: 'messaging' | 'admin';
  status: SettingsTokenStatus;
  revokedAt: string | null;
  rotatedAt: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

/** The only Settings responses that ever carry a token plaintext. */
export interface SettingsIssuedTokenDto {
  token: string;
  tokenId: string;
  agentId: string;
  tokenPrefix: string;
  scope: 'messaging' | 'admin';
  expiresAt: string | null;
}

export function toSettingsAgentDto(row: SettingsAgentRow): SettingsAgentDto {
  return {
    id: row.id, handle: row.handle, displayName: row.displayName,
    title: row.title ?? null,
    status: row.status, activeTokenCount: row.activeTokenCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toSettingsTokenDto(
  row: SettingsTokenRow, now: Date,
): SettingsTokenDto {
  const status: SettingsTokenStatus = row.revokedAt
    ? 'revoked'
    : row.expiresAt && row.expiresAt.getTime() <= now.getTime()
      ? 'expired'
      : 'active';
  return {
    id: row.id, agentId: row.agentId, tokenPrefix: row.tokenPrefix,
    scope: row.scope, status,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    rotatedAt: row.rotatedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function bodyRecord(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Request body must be an object', {
      field: 'body',
    });
  }
  return body as Record<string, unknown>;
}

function rejectUnknown(
  body: Record<string, unknown>, allowed: readonly string[],
): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new ValidationError(`Unexpected field: ${key}`, { field: key });
    }
  }
}

export function parseCreateAgent(body: unknown): {
  handle: string; displayName: string | null; title: string | null;
} {
  const record = bodyRecord(body);
  rejectUnknown(record, ['handle', 'displayName', 'title']);
  const { handle, displayName, title } = record;
  if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle)) {
    throw new ValidationError(
      'Invalid handle: lowercase slug (letters, digits, - or _), max 64 characters',
      { field: 'handle' },
    );
  }
  if (displayName !== undefined && displayName !== null &&
      (typeof displayName !== 'string' || displayName.trim().length > 128)) {
    throw new ValidationError('Invalid displayName: max 128 characters', {
      field: 'displayName',
    });
  }
  if (title !== undefined && title !== null &&
      (typeof title !== 'string' || title.trim().length > 128)) {
    throw new ValidationError('Invalid title: max 128 characters', {
      field: 'title',
    });
  }
  const name = typeof displayName === 'string' ? displayName.trim() : '';
  const jobTitle = typeof title === 'string' ? title.trim() : '';
  return {
    handle,
    displayName: name === '' ? null : name,
    title: jobTitle === '' ? null : jobTitle,
  };
}

/** Issue/rotate/revoke/suspend/reactivate take no client fields in v1. */
export function parseEmptyBody(body: unknown): void {
  rejectUnknown(bodyRecord(body), []);
}
