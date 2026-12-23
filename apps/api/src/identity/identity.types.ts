/**
 * M9 Slice 1 identity core types (spec §3A/§4/§5).
 *
 * Relay-owned concepts only: tenant-scoped roles, the session shape the
 * core consumes, and the three wrapper constants proven in Slice 0.
 * Nothing here imports the auth library — that stays behind
 * `identity-provider.ts` (OIDC boundary, spec §3A.2).
 */

/** Role inside one organization (spec §3). Never a global user field. */
export type OrganizationRole = 'owner' | 'admin' | 'participant' | 'monitor';

export const ORGANIZATION_ROLES: readonly OrganizationRole[] = [
  'owner',
  'admin',
  'participant',
  'monitor',
];

/**
 * Roles that must prove Relay TOTP once per session before Gate A
 * opens (spec §4.2, ADR-0028). Google sign-in never creates this
 * assurance; the account-level `totpVerified` flag alone is not
 * enough — assurance is bound to the individual session.
 */
export const PRIVILEGED_ROLES: ReadonlySet<OrganizationRole> = new Set([
  'owner',
  'admin',
]);

export type MembershipStatus = 'active' | 'locked';

/** One user's membership of one organization (Relay table). */
export interface OrganizationMembership {
  organizationId: string;
  userId: string;
  role: OrganizationRole;
  status: MembershipStatus;
  /** ISO timestamp when known (member lists); null in memory seeds. */
  createdAt?: string | null;
}

/**
 * Deterministic id of the default KANSO organization seeded by the
 * Slice 1 migration. Existing agents/threads backfill to this tenant.
 */
export const DEFAULT_ORGANIZATION_ID =
  '00000000-0000-4000-8000-000000000001';
export const DEFAULT_ORGANIZATION_SLUG = 'kanso';

/** Absolute session lifetime cap, enforced by Relay (spec §7). */
export const ABSOLUTE_SESSION_CAP_MS = 30 * 24 * 3600 * 1000;
/**
 * Remembered-device session lifetime handed to Better Auth
 * (chốt ~30 days); Settings S3a shows this exact source value.
 */
export const IDENTITY_SESSION_EXPIRES_IN_SECONDS = 30 * 24 * 3600;
/**
 * Soft lock after this long without genuine user activity
 * (Owner chốt 2026-12-23, ADR-0028). Background polls never move
 * the marker; only the activity heartbeat and human mutations do.
 */
export const SESSION_IDLE_LOCK_MS = 60 * 60 * 1000;
/**
 * Gate B sensitive-action confirmation lifetime: one-shot and
 * action-bound, at most 2 minutes from code entry to execution.
 */
export const SENSITIVE_CONFIRMATION_TTL_MS = 2 * 60 * 1000;

/** Injectable clock so tests travel in time (Slice 0 wrapper pattern). */
export interface IdentityClock {
  now(): number;
}

export const systemClock: IdentityClock = { now: () => Date.now() };

export function makeFakeClock(start = Date.now()): IdentityClock & {
  advance(ms: number): void;
} {
  let offset = 0;
  return {
    now: () => start + offset,
    advance: (ms: number) => {
      offset += ms;
    },
  };
}

export type MfaMethod = 'totp' | 'backup-code';

/**
 * Gate A MFA assurance bound to one session + user + organization
 * + role snapshot (ADR-0028). Durable for the session's life —
 * there is no freshness window for ordinary chat — and cleared on
 * sign-out, revocation, role/status change, password/TOTP change,
 * organization switch and soft-lock activation.
 */
export interface MfaAssurance {
  mfaVerifiedAt: number;
  mfaMethod: MfaMethod;
  userId: string;
  organizationId: string;
  role: OrganizationRole;
}

export type PrivilegedGateCode =
  | 'ok'
  | 'no_membership'
  | 'account_locked'
  | 'totp_enrollment_required'
  /** Session has no Relay MFA assurance yet (enter code once). */
  | 'step_up_required'
  /** Soft-locked after 60 minutes without genuine activity. */
  | 'session_locked_inactivity';

export interface PrivilegedGateResult {
  ok: boolean;
  code: PrivilegedGateCode;
  role: OrganizationRole | null;
  organizationId: string | null;
  /** True only on the request that transitions into soft lock. */
  justLocked?: boolean;
}

/** Normalized email is the global human identity key (spec §5). */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isPrivilegedRole(
  role: OrganizationRole | null | undefined,
): boolean {
  return role != null && PRIVILEGED_ROLES.has(role);
}
