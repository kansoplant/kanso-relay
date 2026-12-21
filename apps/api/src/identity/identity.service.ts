/**
 * Identity core service: principal resolution, step-up, device
 * sessions and active-organization switching. Depends only on the
 * IdentityProvider contract + Relay store (OIDC boundary §3A.2).
 * Roles/tenant always come from server-side membership, never from
 * request fields.
 */
import { Injectable } from '@nestjs/common';
import {
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../common/errors';
import type { IdentityProvider, IdentitySession } from './identity-provider';
import { IdentityStoreService } from './identity-store.service';
import {
  requireActiveMembership,
  resolveActiveMembership,
} from './identity-tenant';
import {
  DEFAULT_ORGANIZATION_ID,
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
   * GET /identity/routing — server-decided landing capability
   * (Slice 4). Readable while enroll-only/step-up-pending so the
   * UI can route; it grants no content authority by itself.
   */
  async routing(session: IdentitySession | null) {
    const resolved = await this.resolvePrincipal(session);
    return routingCapability(resolved.session, resolved);
  }

  /**
   * POST /identity/step-up — proof recorded only after the provider
   * verifies the code, bound to the post-rotation session.
   */
  async stepUp(
    session: IdentitySession | null,
    headers: Record<string, string | string[] | undefined>,
    code: string,
    method: 'totp' | 'backup-code',
  ): Promise<{ setCookies: string[] }> {
    const principal = await this.resolvePrincipal(session);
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
    if (!code || typeof code !== 'string' || code.length > 32) {
      throw new ValidationError('code is required', { field: 'code' });
    }
    const result = await this.provider.verifyTotp(headers, code, method);
    if (!result.ok || !result.session) {
      throw new UnauthorizedError('Verification code rejected', {
        identityCode: 'totp_rejected',
      });
    }
    this.store.recordStepUp(result.session.sessionId, {
      method,
      userId: principal.session.userId,
      organizationId: principal.membership.organizationId,
      role: principal.membership.role,
    });
    await this.audit?.record({
      actor: `human:${principal.session.userId}`,
      action: 'identity.step_up',
      targetType: 'organization',
      targetId: principal.membership.organizationId,
      metadata: { method },
      tenantId: principal.membership.organizationId,
    }).catch(() => undefined);
    return { setCookies: result.setCookies };
  }

  /**
   * POST /identity/sign-in/verify-code — completes the library
   * two-factor challenge issued after email+password sign-in when
   * TOTP is already enabled (no session exists yet, only the
   * challenge cookie). The verified code is recorded as the Relay
   * step-up proof too, so the user enters it once, like Google.
   */
  async verifySignInCode(
    headers: Record<string, string | string[] | undefined>,
    code: string,
    method: 'totp' | 'backup-code',
  ): Promise<{ setCookies: string[] }> {
    if (!code || typeof code !== 'string' || code.length > 32) {
      throw new ValidationError('code is required', { field: 'code' });
    }
    const result = await this.provider.verifyTotp(headers, code, method);
    if (!result.ok || !result.session) {
      throw new UnauthorizedError('Verification code rejected', {
        identityCode: 'totp_rejected',
      });
    }
    const principal = await this.resolvePrincipal(result.session);
    if (principal.membership?.status === 'active') {
      this.store.recordStepUp(result.session.sessionId, {
        method,
        userId: result.session.userId,
        organizationId: principal.membership.organizationId,
        role: principal.membership.role,
      });
      await this.audit?.record({
        actor: `human:${result.session.userId}`,
        action: 'identity.step_up',
        targetType: 'organization',
        targetId: principal.membership.organizationId,
        metadata: { method, via: 'email_sign_in' },
        tenantId: principal.membership.organizationId,
      }).catch(() => undefined);
    }
    return { setCookies: result.setCookies };
  }

  async listSessions(session: IdentitySession | null) {
    const principal = await this.requireAuthority(session);
    return {
      sessions: await this.provider.listDeviceSessions(
        principal.session.userId,
        principal.session.sessionId,
      ),
    };
  }

  async revokeSession(session: IdentitySession | null, sessionId: string) {
    const principal = await this.requireAuthority(session);
    const revoked = await this.provider.revokeDeviceSession(
      principal.session.userId,
      sessionId,
    );
    if (!revoked) throw new NotFoundError('Not found');
    this.store.clearStepUp(sessionId);
    await this.audit?.record({
      actor: `human:${principal.session.userId}`,
      action: 'identity.session_revoke',
      targetType: 'organization',
      targetId: principal.membership?.organizationId ?? null,
      tenantId: principal.membership!.organizationId,
    }).catch(() => undefined);
    return { revoked: true };
  }

  async revokeOtherSessions(session: IdentitySession | null) {
    const principal = await this.requireAuthority(session);
    const revoked = await this.provider.revokeOtherSessions(
      principal.session.userId,
      principal.session.sessionId,
    );
    this.store.clearUserStepUps(principal.session.userId);
    // Current session keeps authority only after a fresh step-up.
    return { revoked };
  }

  /**
   * Switch active organization. Cross-tenant targets are a
   * non-disclosing 404; switching clears step-up (role may differ).
   */
  async switchOrganization(
    session: IdentitySession | null,
    organizationId: string,
  ) {
    const principal = await this.resolvePrincipal(session);
    const membership = requireActiveMembership(
      principal.memberships,
      organizationId,
    );
    // Privileged in the target org needs step-up there first via
    // enroll/step-up flow; switching itself grants no authority
    // because the gate re-checks on every authority route and the
    // old proof is cleared below.
    await this.provider.setActiveOrganization(
      principal.session.sessionToken,
      organizationId,
    );
    this.store.clearStepUp(principal.session.sessionId);
    await this.audit?.record({
      actor: `human:${principal.session.userId}`,
      action: 'identity.active_organization_switch',
      targetType: 'organization',
      targetId: organizationId,
      tenantId: organizationId,
    }).catch(() => undefined);
    return { organizationId, role: membership.role };
  }

  /** Authority routes: membership + privileged gate must pass. */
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
}
