/**
 * Cross-tenant guard helpers (spec §3A.1). Tenant is always derived
 * server-side from the session/token, never accepted from the client
 * as an authority claim. Denials are non-disclosing: a row in another
 * organization looks exactly like a row that does not exist.
 */
import { NotFoundError } from '../common/errors';
import type { OrganizationMembership } from './identity.types';

export function assertSameTenant(
  expectedOrganizationId: string,
  actualOrganizationId: string | null | undefined,
): void {
  if (!actualOrganizationId || actualOrganizationId !== expectedOrganizationId) {
    throw new NotFoundError('Not found');
  }
}

/**
 * The membership that authorizes `organizationId`, or a
 * non-disclosing 404. Locked memberships authorize nothing.
 */
export function requireActiveMembership(
  memberships: readonly OrganizationMembership[],
  organizationId: string,
): OrganizationMembership {
  const membership = memberships.find(
    (m) => m.organizationId === organizationId && m.status === 'active',
  );
  if (!membership) throw new NotFoundError('Not found');
  return membership;
}

/**
 * Pick the session's active membership: the stored active org when
 * the user still belongs to it, else their first active membership
 * (default KANSO org first). Null when they belong nowhere — a
 * signed-in stranger has no role and no authority.
 */
export function resolveActiveMembership(
  memberships: readonly OrganizationMembership[],
  activeOrganizationId: string | null,
  defaultOrganizationId: string,
): OrganizationMembership | null {
  // An explicitly active organization wins even when locked, so the
  // gate reports account_locked instead of silently falling through
  // to another tenant. Without one, prefer an active membership.
  const explicit = memberships.find(
    (m) => m.organizationId === activeOrganizationId,
  );
  if (explicit) return explicit;
  const active = memberships.filter((m) => m.status === 'active');
  return (
    active.find((m) => m.organizationId === defaultOrganizationId) ??
    active[0] ??
    memberships[0] ??
    null
  );
}

/** Tenant-scope a list query result set (defense in depth). */
export function filterByTenant<T extends { organizationId: string }>(
  rows: readonly T[],
  organizationId: string,
): T[] {
  return rows.filter((row) => row.organizationId === organizationId);
}

/** Agent tokens belong to exactly one tenant (spec §3A.1). */
export function assertAgentTenant(
  agentTenantId: string | null | undefined,
  organizationId: string,
): void {
  assertSameTenant(organizationId, agentTenantId);
}
