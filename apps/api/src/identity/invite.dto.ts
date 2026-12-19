/**
 * Strict REST DTO parsing for invite endpoints (Slice 2).
 * Unknown fields are rejected (a client can never smuggle
 * organizationId / role escalation fields), types and bounds are
 * checked here, semantics (authority, state) in the service.
 * Errors are stable: 422 VALIDATION_ERROR + details.field, except
 * role `owner`, which is an explicit 403 invite_role_forbidden
 * (no client Owner, Owner chốt Slice 2).
 */
import { HttpStatus } from '@nestjs/common';
import { isUuid } from '../common/validation';
import { normalizeEmail, type OrganizationRole } from './identity.types';
import {
  InviteError,
  MAX_INVITE_GRANTS,
  inviteRoleForbidden,
  type InvitableRole,
} from './invite.types';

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

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseEmail(value: unknown, field = 'email'): string {
  if (typeof value !== 'string') throw validation(field, 'email is required');
  const email = normalizeEmail(value);
  if (email.length > 320 || !EMAIL_RE.test(email)) {
    throw validation(field, 'email is invalid');
  }
  return email;
}

export interface CreateInviteDto {
  email: string;
  role: InvitableRole;
  threadIds: string[];
  grantExpiresAt: Date | null;
}

export function parseCreateInvite(body: unknown, now: Date): CreateInviteDto {
  const record = asRecord(body);
  rejectUnknown(record, ['email', 'role', 'threadIds', 'grantExpiresAt']);
  const email = parseEmail(record.email);
  if (record.role === 'owner') throw inviteRoleForbidden();
  if (!['admin', 'participant', 'monitor'].includes(record.role as string)) {
    throw validation('role', 'role must be admin, participant or monitor');
  }
  let threadIds: string[] = [];
  if (record.threadIds !== undefined) {
    if (!Array.isArray(record.threadIds) ||
        record.threadIds.length > MAX_INVITE_GRANTS) {
      throw validation('threadIds', `threadIds must be an array of at most ${MAX_INVITE_GRANTS} ids`);
    }
    for (const id of record.threadIds) {
      if (!isUuid(id)) throw validation('threadIds', 'threadIds must be UUIDs');
    }
    threadIds = [...new Set(record.threadIds as string[])];
  }
  let grantExpiresAt: Date | null = null;
  if (record.grantExpiresAt !== undefined && record.grantExpiresAt !== null) {
    if (typeof record.grantExpiresAt !== 'string') {
      throw validation('grantExpiresAt', 'grantExpiresAt must be an ISO date');
    }
    grantExpiresAt = new Date(record.grantExpiresAt);
    const max = now.getTime() + 365 * 24 * 3600 * 1000;
    if (Number.isNaN(grantExpiresAt.getTime()) ||
        grantExpiresAt.getTime() <= now.getTime() ||
        grantExpiresAt.getTime() > max) {
      throw validation('grantExpiresAt', 'grantExpiresAt must be within the next year');
    }
    if (threadIds.length === 0) {
      throw validation('grantExpiresAt', 'grantExpiresAt requires threadIds');
    }
  }
  const role = record.role as InvitableRole;
  // Owner chốt Slice 3: a monitor must hold at least one view
  // grant, so a monitor invite requires >=1 pre-assigned thread
  // (server invariant; the picker enforces it in the UI too).
  if (role === 'monitor' && threadIds.length === 0) {
    throw new InviteError(HttpStatus.UNPROCESSABLE_ENTITY,
      'monitor_grant_required',
      'A monitor invite requires at least one thread grant',
      { field: 'threadIds' });
  }
  // The grant must still be active when the invite is accepted:
  // its expiry must outlive the 7-day invite window.
  if (role === 'monitor' && grantExpiresAt !== null &&
      grantExpiresAt.getTime() <= now.getTime() + 7 * 24 * 3600 * 1000) {
    throw validation('grantExpiresAt',
      'monitor grant expiry must outlive the invite window');
  }
  return { email, role, threadIds, grantExpiresAt };
}

export function parseToken(value: unknown): string {
  if (typeof value !== 'string' || value.length < 20 || value.length > 200) {
    throw validation('token', 'token is required');
  }
  return value;
}

export interface AcceptPasswordDto {
  token: string;
  password: string;
  displayName: string | null;
  email: string | null;
}

export function parseAcceptPassword(body: unknown): AcceptPasswordDto {
  const record = asRecord(body);
  rejectUnknown(record, ['token', 'password', 'displayName', 'email']);
  const token = parseToken(record.token);
  if (typeof record.password !== 'string' ||
      record.password.length < 8 || record.password.length > 128) {
    throw validation('password', 'password must be 8-128 characters');
  }
  let displayName: string | null = null;
  if (record.displayName !== undefined && record.displayName !== null) {
    if (typeof record.displayName !== 'string' ||
        record.displayName.trim().length === 0 ||
        record.displayName.length > 80) {
      throw validation('displayName', 'displayName must be 1-80 characters');
    }
    displayName = record.displayName.trim();
  }
  return {
    token,
    password: record.password,
    displayName,
    email: record.email === undefined ? null : parseEmail(record.email),
  };
}

export function parseTokenBody(body: unknown): { token: string } {
  const record = asRecord(body);
  rejectUnknown(record, ['token']);
  return { token: parseToken(record.token) };
}

export function parseInviteStatusQuery(
  value: unknown,
): 'pending' | 'accepted' | 'revoked' | 'expired' | null {
  if (value === undefined || value === 'pending') return 'pending';
  if (value === 'all') return null;
  if (['accepted', 'revoked', 'expired'].includes(value as string)) {
    return value as 'accepted' | 'revoked' | 'expired';
  }
  throw validation('status', 'status is invalid');
}

/** Authority matrix for inviting/managing a target role. */
export function canManageInviteRole(
  actorRole: OrganizationRole,
  targetRole: InvitableRole,
): boolean {
  if (actorRole === 'owner') return true;
  if (actorRole === 'admin') return targetRole !== 'admin';
  return false;
}
