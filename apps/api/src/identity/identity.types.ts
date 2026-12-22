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

/** Roles that must pass Relay TOTP step-up on every session (spec §4.2). */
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
/** Step-up proof freshness for sensitive actions (spec §7). */
export const STEP_UP_FRESH_MS = 5 * 60 * 1000;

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

/** Step-up proof bound to one session + user + role snapshot. */
export interface StepUpProof {
  at: number;
  method: 'totp' | 'backup-code';
  userId: string;
  organizationId: string;
  role: OrganizationRole;
}

export type PrivilegedGateCode =
  | 'ok'
  | 'no_membership'
  | 'account_locked'
  | 'totp_enrollment_required'
  | 'step_up_required';

export interface PrivilegedGateResult {
  ok: boolean;
  code: PrivilegedGateCode;
  role: OrganizationRole | null;
  organizationId: string | null;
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
