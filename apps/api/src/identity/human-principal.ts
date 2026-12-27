/**
 * Human principal + routing capability (M9 Slice 4).
 *
 * A human principal is the cookie-session counterpart of
 * AuthenticatedAgent: identity and role come only from the
 * server-side session + organization membership (never client
 * fields), and the principal is bound to exactly one tenant (the
 * session's active organization). It carries no agent id and no
 * token scope — human authority and agent/viewer-token authority
 * are separate credential kinds and are never combined.
 */
import {
  humanLandingForRole,
  type HumanGateCode,
  type HumanRoutingCapabilityDto,
} from '@kanso-relay/shared';
import type { IdentitySession } from './identity-provider';
import type { ResolvedPrincipal } from './identity.service';
import type { OrganizationRole } from './identity.types';

export interface HumanPrincipal {
  kind: 'human';
  userId: string;
  email: string;
  displayName: string | null;
  /** Tenant binding: every query for this principal filters on it. */
  organizationId: string;
  role: OrganizationRole;
  sessionId: string;
  /** Account has verified TOTP (Gate B applies when true). */
  totpVerified: boolean;
}

/** Principal for an authorized (gate-ok, active member) session. */
export function toHumanPrincipal(
  resolved: ResolvedPrincipal,
): HumanPrincipal | null {
  const { session, membership, gate } = resolved;
  if (!membership || membership.status !== 'active' || !gate.ok) {
    return null;
  }
  return {
    kind: 'human',
    userId: session.userId,
    email: session.email,
    displayName: session.displayName,
    organizationId: membership.organizationId,
    role: membership.role,
    sessionId: session.sessionId,
    totpVerified: session.totpVerified,
  };
}

/**
 * Landing capability for GET /identity/routing. Returned even when
 * Gate A blocks (enroll / assurance missing / account locked /
 * inactivity soft lock) so the UI can route to the right screen;
 * content routes still enforce the gate, and
 * canMessages/canMonitor/canSendMessage stay false until it passes.
 */
export function routingCapability(
  session: IdentitySession,
  resolved: ResolvedPrincipal,
): HumanRoutingCapabilityDto {
  const { membership, gate } = resolved;
  const role = membership?.role ?? null;
  const authorized = toHumanPrincipal(resolved) !== null;
  return {
    userId: session.userId,
    email: session.email,
    displayName: session.displayName,
    organizationId: membership?.organizationId ?? null,
    role,
    gate: gate.code as HumanGateCode,
    landing: role ? humanLandingForRole(role) : null,
    canMessages: authorized && role !== 'monitor',
    // Same gate as the human-chat mutations: the monitor role
    // is read-only even in a thread it can view (ADR-0033).
    canSendMessage: authorized && role !== 'monitor',
    canMonitor: authorized,
    monitorScope: !authorized
      ? 'none'
      : role === 'owner'
        ? 'agent-agent-default'
        : 'granted',
  };
}
