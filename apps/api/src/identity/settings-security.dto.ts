/**
 * Settings S3a/S3b request parsing + response DTOs. Bodies and
 * filter queries are strict: the client never chooses tenant or
 * role, audit filters are exact-match only (no keyword/display
 * identity in v1, plan S3a), so any field outside the allowlist
 * is a 422 naming the field. The system-security DTO is
 * read-only status derived from env + chốt session policy —
 * it carries no mutation affordance and no recovery clock.
 */
import { viewerFallbackEnabled } from '../auth/viewer-fallback';
import { ValidationError } from '../common/errors';
import { assertUuid } from '../common/validation';
import {
  IDENTITY_SESSION_EXPIRES_IN_SECONDS, PRIVILEGED_ROLES,
  SENSITIVE_CONFIRMATION_TTL_MS, SESSION_IDLE_LOCK_MS,
  type OrganizationRole,
} from './identity.types';
import type {
  SettingsAllowlistRow, SettingsAuditFilters, SettingsAuditRow,
} from './settings-security-store';

export interface SettingsAllowlistDto {
  id: string;
  senderAgentId: string;
  senderHandle: string;
  recipientAgentId: string;
  recipientHandle: string;
  senderEntryCount: number;
  /** True when this is the sender's only row (removing widens). */
  isLastForSender: boolean;
  createdAt: string;
}

export function toSettingsAllowlistDto(
  row: SettingsAllowlistRow,
): SettingsAllowlistDto {
  return {
    id: row.id,
    senderAgentId: row.senderAgentId,
    senderHandle: row.senderHandle,
    recipientAgentId: row.recipientAgentId,
    recipientHandle: row.recipientHandle,
    senderEntryCount: row.senderEntryCount,
    isLastForSender: row.senderEntryCount <= 1,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Time / actor / action / target only — no outcome, no content. */
export interface SettingsAuditDto {
  id: string;
  createdAt: string;
  actor: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
}

export function toSettingsAuditDto(
  row: SettingsAuditRow,
): SettingsAuditDto {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    actor: row.actor,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
  };
}

export type ViewerFallbackState =
  | 'enabled' | 'disabled' | 'temporarily-reenabled';

export interface SystemSecurityDto {
  sessionPolicy: {
    /** Chốt: remembered device/session lifetime (~30 days). */
    rememberDeviceDays: number;
    /** Chốt: TOTP is mandatory for these roles. */
    totpRequiredRoles: OrganizationRole[];
    /** Soft lock after this many minutes without real activity. */
    idleLockMinutes: number;
    /** Gate B one-shot confirmation lifetime, minutes. */
    sensitiveConfirmationMinutes: number;
  };
  viewerFallback: {
    /** Effective kv_ acceptance right now (server rule). */
    enabled: boolean;
    state: ViewerFallbackState;
    /** Parsed VIEWER_FALLBACK_REENABLE_UNTIL, or null. */
    reenableUntil: string | null;
    /** Read-only in this slice: env/runbook changes only. */
    readOnly: true;
  };
}

/**
 * Derive the kv_ fallback status from env exactly as the server
 * enforces it (viewer-fallback.ts): flag off + a re-enable
 * timestamp ≤24h ahead is temporarily re-enabled; an invalid,
 * past or >24h timestamp fails closed to disabled. No countdown
 * is computed — the 7-day recovery clock is not durable state
 * the UI may promise (plan S3b).
 */
export function viewerFallbackStatus(
  env: NodeJS.ProcessEnv, now: number,
): SystemSecurityDto['viewerFallback'] {
  const flagOff = env.VIEWER_FALLBACK_ENABLED === 'false' ||
    env.VIEWER_FALLBACK_ENABLED === '0';
  const rawUntil = env.VIEWER_FALLBACK_REENABLE_UNTIL;
  const parsed = rawUntil ? Date.parse(rawUntil) : Number.NaN;
  const reenableUntil = flagOff && Number.isFinite(parsed)
    ? new Date(parsed).toISOString()
    : null;
  const enabled = viewerFallbackEnabled(env, now);
  return {
    enabled,
    state: !flagOff
      ? 'enabled'
      : enabled ? 'temporarily-reenabled' : 'disabled',
    reenableUntil,
    readOnly: true,
  };
}

export function systemSecurityDto(
  env: NodeJS.ProcessEnv, now: number,
): SystemSecurityDto {
  return {
    sessionPolicy: {
      rememberDeviceDays:
        IDENTITY_SESSION_EXPIRES_IN_SECONDS / (24 * 3600),
      totpRequiredRoles: [...PRIVILEGED_ROLES],
      idleLockMinutes: SESSION_IDLE_LOCK_MS / 60_000,
      sensitiveConfirmationMinutes:
        SENSITIVE_CONFIRMATION_TTL_MS / 60_000,
    },
    viewerFallback: viewerFallbackStatus(env, now),
  };
}

function rejectUnknownKeys(
  record: Record<string, unknown>, allowed: readonly string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new ValidationError(`Unexpected field: ${key}`, { field: key });
    }
  }
}

export function parseAddAllowlist(body: unknown): {
  senderAgentId: string; recipientAgentId: string;
} {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ValidationError('Request body must be an object', {
      field: 'body',
    });
  }
  const record = body as Record<string, unknown>;
  rejectUnknownKeys(record, ['senderAgentId', 'recipientAgentId']);
  const senderAgentId = assertUuid(record.senderAgentId, 'senderAgentId');
  const recipientAgentId = assertUuid(
    record.recipientAgentId, 'recipientAgentId');
  if (senderAgentId === recipientAgentId) {
    throw new ValidationError('An agent cannot allowlist itself', {
      field: 'recipientAgentId',
    });
  }
  return { senderAgentId, recipientAgentId };
}

export function parseAllowlistQuery(
  query: Record<string, unknown>,
): { senderAgentId?: string; recipientAgentId?: string } {
  rejectUnknownKeys(query, [
    'senderAgentId', 'recipientAgentId', 'limit', 'offset',
  ]);
  return {
    ...(query.senderAgentId === undefined ? {} : {
      senderAgentId: assertUuid(query.senderAgentId, 'senderAgentId'),
    }),
    ...(query.recipientAgentId === undefined ? {} : {
      recipientAgentId: assertUuid(
        query.recipientAgentId, 'recipientAgentId'),
    }),
  };
}

const AUDIT_FILTER_LIMITS = {
  actor: 64, action: 128, targetType: 64, targetId: 255,
} as const;

function exactFilter(
  query: Record<string, unknown>, field: keyof typeof AUDIT_FILTER_LIMITS,
): string | undefined {
  const value = query[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' ||
      value.length > AUDIT_FILTER_LIMITS[field]) {
    throw new ValidationError(
      `Invalid ${field}: exact-match string, max ` +
        `${AUDIT_FILTER_LIMITS[field]} characters`,
      { field },
    );
  }
  return value;
}

function timeFilter(
  query: Record<string, unknown>, field: 'from' | 'to',
): Date | undefined {
  const value = query[field];
  if (value === undefined) return undefined;
  const date = typeof value === 'string' ? new Date(value) : new Date(NaN);
  if (Number.isNaN(date.getTime())) {
    throw new ValidationError(
      `Invalid ${field}: must be an ISO 8601 date`, { field });
  }
  return date;
}

export function parseAuditQuery(
  query: Record<string, unknown>,
): SettingsAuditFilters {
  rejectUnknownKeys(query, [
    'actor', 'action', 'targetType', 'targetId', 'from', 'to',
    'limit', 'offset',
  ]);
  const filters: SettingsAuditFilters = {
    actor: exactFilter(query, 'actor'),
    action: exactFilter(query, 'action'),
    targetType: exactFilter(query, 'targetType'),
    targetId: exactFilter(query, 'targetId'),
    from: timeFilter(query, 'from'),
    to: timeFilter(query, 'to'),
  };
  if (filters.from && filters.to && filters.from > filters.to) {
    throw new ValidationError('Invalid from: must be on or before to', {
      field: 'from',
    });
  }
  return filters;
}
