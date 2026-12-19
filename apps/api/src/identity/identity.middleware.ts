/**
 * Identity middleware: route allowlist + Wrapper 1 (absolute cap)
 * + enroll-only restriction, on every /api/auth/* and /identity/*
 * request. No-op when identity is disabled, and it never touches
 * agent-token routes.
 *
 * Order: allowlist 404 first (library never sees the route), then
 * session resolution, absolute-cap revoke (entry routes continue so
 * fresh sign-in is never blocked), locked-membership denial,
 * enroll-only denial, then either the library handler (/api/auth/*)
 * or Nest routing (/identity/*, session attached to the request).
 */
import { Inject, Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { IDENTITY_CONFIG, type IdentityConfig } from './identity-config';
import {
  IDENTITY_PROVIDER,
  type IdentityProvider,
  type IdentitySession,
} from './identity-provider';
import {
  isAllowlistedAuthRoute,
  isAuthPath,
  isEnrollOnlyRoute,
  isEntryAuthRoute,
  isIdentityPath,
} from './identity-routes';
import { IdentityStoreService } from './identity-store.service';
import { resolveActiveMembership } from './identity-tenant';
import {
  ABSOLUTE_SESSION_CAP_MS,
  DEFAULT_ORGANIZATION_ID,
  isPrivilegedRole,
  systemClock,
  type IdentityClock,
} from './identity.types';

export interface IdentityRequest extends Request {
  identitySession?: IdentitySession | null;
}

export const IDENTITY_CLOCK = 'IDENTITY_CLOCK';

@Injectable()
export class IdentityMiddleware implements NestMiddleware {
  constructor(
    @Inject(IDENTITY_CONFIG) private readonly config: IdentityConfig,
    @Inject(IDENTITY_PROVIDER) private readonly provider: IdentityProvider,
    private readonly store: IdentityStoreService,
    @Inject(IDENTITY_CLOCK) private readonly clock: IdentityClock = systemClock,
  ) {}

  async use(req: IdentityRequest, res: Response, next: NextFunction): Promise<void> {
    // Nest binds middleware per-route and Express strips the mount
    // path from req.path; originalUrl always carries the full path.
    const path = new URL(req.originalUrl, 'http://identity.local').pathname;
    if (!this.config.enabled) { next(); return; }
    const humanRoute = isAuthPath(path) || isIdentityPath(path);
    // Wrappers cover every route carrying a human session cookie
    // (core/human routes included), not only /api/auth + /identity.
    // Agent-token-only requests (no session cookie) pass through.
    if (!humanRoute && !/better-auth|session_token/.test(String(req.headers.cookie ?? ''))) {
      next(); return;
    }
    if (isAuthPath(path) && !isAllowlistedAuthRoute(req.method, path, this.config.mailEnabled, this.config.oauthProviderId)) {
      this.deny(res, 404, 'route_not_allowlisted', 'Not found');
      return;
    }

    const session = await this.provider.getSession(req.headers).catch(() => null);
    req.identitySession = session;

    if (session) {
      const overCap =
        this.clock.now() - session.createdAt.getTime() > ABSOLUTE_SESSION_CAP_MS;
      if (overCap) {
        await this.provider.revokeSessionToken(session.sessionToken);
        this.store.clearStepUp(session.sessionId);
        req.identitySession = null;
        if (!isEntryAuthRoute(path)) {
          this.deny(res, 401, 'absolute_expiry', 'Session expired');
          return;
        }
        // Entry route: continue unauthenticated into fresh sign-in.
      } else {
        const blocked = await this.checkMembershipRestrictions(session, path);
        if (blocked) {
          this.deny(res, 403, blocked, 'Forbidden');
          return;
        }
        if (path === '/api/auth/sign-out' || path === '/api/auth/revoke-session') {
          this.store.clearStepUp(session.sessionId);
        }
      }
    }

    if (isAuthPath(path)) {
      // Library handler routes on req.url incl. OAuth callback query;
      // undo Nest/Express mount stripping (baseUrl + stripped url)
      // before delegating, or the handler drops path and query.
      req.baseUrl = '';
      req.url = req.originalUrl;
      await this.provider.handleAuthRequest(req, res);
      return;
    }
    next();
  }

  /**
   * Locked membership: only get-session/sign-out remain reachable.
   * Privileged without verified TOTP: enroll-only routes only.
   * Returns the denial code, or null when the request may proceed.
   * Sign-in/callback entry routes are never blocked here (the new
   * session does not exist yet when they run).
   */
  private async checkMembershipRestrictions(
    session: IdentitySession,
    path: string,
  ): Promise<string | null> {
    if (isEntryAuthRoute(path)) return null;
    // Invite acceptance grants no authority in the current org;
    // the binding + exact-email checks govern it. An enroll-only
    // or locked member of one org may still accept another org's
    // invite (the gate then applies to the new membership).
    if (path.startsWith('/identity/invites/accept/')) return null;
    const memberships = await this.store.listMemberships(session.userId);
    const membership = resolveActiveMembership(
      memberships,
      session.activeOrganizationId,
      DEFAULT_ORGANIZATION_ID,
    );
    if (!membership) return null; // no authority; service layer denies
    if (membership.status !== 'active') {
      return path === '/api/auth/get-session' || path === '/api/auth/sign-out'
        ? null
        : 'account_locked';
    }
    if (
      isPrivilegedRole(membership.role) &&
      !session.totpVerified &&
      !isEnrollOnlyRoute(path)
    ) {
      return 'totp_enrollment_required';
    }
    return null;
  }

  private deny(res: Response, status: number, code: string, message: string): void {
    res.status(status).json({ error: { code, message, details: { identityCode: code } } });
  }
}
