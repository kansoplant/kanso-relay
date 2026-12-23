/**
 * Identity core service: principal resolution, Gate A status,
 * device sessions and active-organization switching (ADR-0028).
 * Code-entry actions (step-up, unlock, heartbeat, Gate B
 * confirmation) live in SessionActionsService. Depends only on
 * the IdentityProvider contract + Relay store (OIDC boundary
 * §3A.2). Roles/tenant always come from server-side membership,
 * never request fields. Audit is metadata-only.
 */
import { Injectable } from '@nestjs/common';
import {
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../common/errors';
import type { IdentityProvider, IdentitySession } from './identity-provider';
import { IdentityStoreService } from './identity-store.service';
import {
  requireActiveMembership,
  resolveActiveMembership,
} from './identity-tenant';
import {
  DEFAULT_ORGANIZATION_ID,
  SESSION_IDLE_LOCK_MS,
  type OrganizationMembership,
  type PrivilegedGateResult,
} from './identity.types';
import { routingCapability } from './human-principal';

export interface IdentityAuditPort {
  record(input: {
    tenantId: string;
    actor: string;
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    metadata?: Record<string, unknown> | null;
  }): Promise<unknown>;
}

export interface ResolvedPrincipal {
  session: IdentitySession;
  membership: OrganizationMembership | null;
  memberships: OrganizationMembership[];
  gate: PrivilegedGateResult;
}

@Injectable()
export class IdentityService {
  constructor(
    private readonly provider: IdentityProvider,
    private readonly store: IdentityStoreService,
    private readonly audit: IdentityAuditPort | null = null,
  ) {}

  private get gate() {
    return this.store.sessionGate;
  }

  async resolvePrincipal(
    session: IdentitySession | null,
  ): Promise<ResolvedPrincipal> {
    if (!session) throw new UnauthorizedError('Authentication required');
    const memberships = await this.store.listMemberships(session.userId);
    const membership = resolveActiveMembership(
      memberships,
      session.activeOrganizationId,
      DEFAULT_ORGANIZATION_ID,
    );
    const gate = this.store.privilegedGate({
      sessionId: session.sessionId,
      userId: session.userId,
      membership,
      totpVerified: session.totpVerified,
    });
    if (gate.justLocked && membership) {
      await this.record(session.userId, membership.organizationId,
        'identity.session_locked_inactivity', {
          role: membership.role,
          idleLockMinutes: SESSION_IDLE_LOCK_MS / 60_000,
        });
    }
    return { session, membership, memberships, gate };
  }

  /** GET /identity/me — gate status only; enroll-only may read this. */
  async me(session: IdentitySession | null) {
    const { session: s, membership, memberships, gate } =
      await this.resolvePrincipal(session);
    return {
      userId: s.userId,
      email: s.email,
      displayName: s.displayName,
      emailVerified: s.emailVerified,
      totpVerified: s.totpVerified,
      organizationId: membership?.organizationId ?? null,
      role: membership?.role ?? null,
      gate: gate.code,
      memberships: memberships
        .filter((m) => m.status === 'active')
        .map((m) => ({ organizationId: m.organizationId, role: m.role })),
    };
  }

  /**
   * GET /identity/routing — server-decided landing capability.
   * Readable while enroll-only / assurance-pending / soft-locked
   * so the UI can route; it grants no content authority by itself.
   */
  async routing(session: IdentitySession | null) {
    const resolved = await this.resolvePrincipal(session);
    return routingCapability(resolved.session, resolved);
  }

  /** Genuine-activity marker for human mutations (guard-called). */
  touchActivity(session: IdentitySession): void {
    this.gate.touchActivity(session.sessionId, session.userId);
  }

  async listSessions(session: IdentitySession | null) {
    const principal = await this.requireAuthority(session);
    const sessions = await this.provider.listDeviceSessions(
      principal.session.userId,
      principal.session.sessionId,
    );
    return {
      sessions: sessions.map((device) => {
        const state = this.gate.state(device.sessionId);
        return {
          ...device,
          mfaVerifiedAt: state?.assurance
            ? new Date(state.assurance.mfaVerifiedAt).toISOString()
            : null,
          mfaMethod: state?.assurance?.mfaMethod ?? null,
          lastActivityAt: state
            ? new Date(state.lastActivityAt).toISOString()
            : null,
          locked: state?.locked ?? false,
        };
      }),
    };
  }

  async revokeSession(session: IdentitySession | null, sessionId: string) {
    const principal = await this.requireAuthority(session);
    const revoked = await this.provider.revokeDeviceSession(
      principal.session.userId,
      sessionId,
    );
    if (!revoked) throw new NotFoundError('Not found');
    this.gate.clearSession(sessionId);
    await this.record(principal.session.userId,
      principal.membership!.organizationId, 'identity.session_revoke',
      { scope: sessionId === principal.session.sessionId ? 'self' : 'device' });
    return { revoked: true };
  }

  async revokeOtherSessions(session: IdentitySession | null) {
    const principal = await this.requireAuthority(session);
    const revoked = await this.provider.revokeOtherSessions(
      principal.session.userId,
      principal.session.sessionId,
    );
    // Other devices lose assurance/confirmations immediately; the
    // current session just passed Gate B and keeps its assurance.
    this.gate.clearUserSessions(
      principal.session.userId, principal.session.sessionId);
    await this.record(principal.session.userId,
      principal.membership!.organizationId, 'identity.session_revoke',
      { scope: 'others', revoked });
    return { revoked };
  }

  /**
   * Switch active organization. Cross-tenant targets are a
   * non-disclosing 404; switching clears assurance (role may
   * differ) and is refused while soft-locked.
   */
  async switchOrganization(
    session: IdentitySession | null,
    organizationId: string,
  ) {
    const principal = await this.resolvePrincipal(session);
    if (principal.gate.code === 'session_locked_inactivity') {
      throw new ForbiddenError('Session locked', {
        identityCode: 'session_locked_inactivity',
      });
    }
    const membership = requireActiveMembership(
      principal.memberships,
      organizationId,
    );
    await this.provider.setActiveOrganization(
      principal.session.sessionToken,
      organizationId,
    );
    this.gate.clearAssurance(principal.session.sessionId);
    await this.record(principal.session.userId, organizationId,
      'identity.active_organization_switch', {});
    return { organizationId, role: membership.role };
  }

  /** Authority routes: membership + Gate A must pass. */
  private async requireAuthority(
    session: IdentitySession | null,
  ): Promise<ResolvedPrincipal> {
    const principal = await this.resolvePrincipal(session);
    if (!principal.gate.ok) {
      throw new ForbiddenError('Step-up required', {
        identityCode: principal.gate.code,
      });
    }
    return principal;
  }

  requireActiveMember(
    principal: ResolvedPrincipal,
  ): OrganizationMembership {
    if (!principal.membership) {
      throw new ForbiddenError('No organization membership', {
        identityCode: 'no_membership',
      });
    }
    if (principal.membership.status !== 'active') {
      throw new ForbiddenError('Account locked', {
        identityCode: 'account_locked',
      });
    }
    return principal.membership;
  }

  async record(
    userId: string,
    organizationId: string,
    action: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.audit?.record({
      actor: `human:${userId}`,
      action,
      targetType: 'organization',
      targetId: organizationId,
      metadata,
      tenantId: organizationId,
    }).catch(() => undefined);
  }
}
