/**
 * Settings S4 request parsing + response DTOs (personal profile).
 * Bodies are strict: the client never chooses user, tenant or
 * role — any field outside the allowlist (including `userId`,
 * `email`, `role`) is a 422 naming the field, so a cross-user or
 * privilege-escalation attempt fails before any provider call.
 * Email and role are read-only in this slice; only the display
 * name is editable. Password fields are length-bounded here and
 * never echoed back, logged or audited.
 */
import { ValidationError } from '../common/errors';
import type { OrganizationRole } from './identity.types';

/** Library minimum (better-auth emailAndPassword default). */
export const PROFILE_PASSWORD_MIN_LENGTH = 8;
/** Bound hashing cost / payload abuse; library max is higher. */
export const PROFILE_PASSWORD_MAX_LENGTH = 128;
export const PROFILE_DISPLAY_NAME_MAX_LENGTH = 80;

export interface SettingsProfileDto {
  userId: string;
  displayName: string | null;
  email: string;
  emailVerified: boolean;
  /** Read-only: role changes stay on the member-admin surface. */
  role: OrganizationRole;
  organizationId: string;
  /** True when a credential (email+password) login exists. */
  hasPassword: boolean;
  /** Linked login methods, e.g. ['credential', 'google']. */
  providers: string[];
  totpVerified: boolean;
  /** Owner/Admin must keep TOTP (privileged gate); UI warns. */
  totpRequired: boolean;
}

function record(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ValidationError('Request body must be an object', {
      field: 'body',
    });
  }
  return body as Record<string, unknown>;
}

function rejectUnknownKeys(
  input: Record<string, unknown>, allowed: readonly string[],
): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw new ValidationError(`Unexpected field: ${key}`, { field: key });
    }
  }
}

export function parseUpdateDisplayName(body: unknown): {
  displayName: string;
} {
  const input = record(body);
  rejectUnknownKeys(input, ['displayName']);
  const raw = input.displayName;
  if (typeof raw !== 'string') {
    throw new ValidationError('displayName is required', {
      field: 'displayName',
    });
  }
  const displayName = raw.trim().replace(/\s+/g, ' ');
  if (displayName.length === 0 ||
      displayName.length > PROFILE_DISPLAY_NAME_MAX_LENGTH) {
    throw new ValidationError(
      `displayName must be 1-${PROFILE_DISPLAY_NAME_MAX_LENGTH} characters`,
      { field: 'displayName' },
    );
  }
  // Control characters have no place in a display name (log/UI safety).
  if ([...displayName].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  })) {
    throw new ValidationError('displayName contains control characters', {
      field: 'displayName',
    });
  }
  return { displayName };
}

function passwordField(
  input: Record<string, unknown>, field: string, minLength: number,
): string {
  const value = input[field];
  if (typeof value !== 'string' ||
      value.length < minLength ||
      value.length > PROFILE_PASSWORD_MAX_LENGTH) {
    throw new ValidationError(
      `${field} must be ${minLength}-${PROFILE_PASSWORD_MAX_LENGTH} characters`,
      { field },
    );
  }
  return value;
}

export function parseChangePassword(body: unknown): {
  currentPassword: string; newPassword: string;
} {
  const input = record(body);
  // No revokeOtherSessions choice: the server always revokes other
  // sessions on password change (threat model, docs/m9).
  rejectUnknownKeys(input, ['currentPassword', 'newPassword']);
  const currentPassword = passwordField(input, 'currentPassword', 1);
  const newPassword = passwordField(
    input, 'newPassword', PROFILE_PASSWORD_MIN_LENGTH);
  if (newPassword === currentPassword) {
    throw new ValidationError(
      'newPassword must differ from currentPassword',
      { field: 'newPassword' },
    );
  }
  return { currentPassword, newPassword };
}

/**
 * TOTP disable / backup-code regeneration. `password` is required
 * by the service when the account has a credential login and must
 * be absent-or-ignored for passwordless (Google-only) accounts —
 * the library re-checks it either way.
 */
export function parseTotpAction(body: unknown): { password?: string } {
  if (body === undefined || body === null) return {};
  const input = record(body);
  rejectUnknownKeys(input, ['password']);
  if (input.password === undefined) return {};
  return { password: passwordField(input, 'password', 1) };
}
