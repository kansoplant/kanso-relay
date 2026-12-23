/**
 * HumanSessionGuard (M9 Slice 4): cookie-session authorization for
 * human content routes (Messages/Monitor) and future human
 * mutations. Contract:
 *
 * - Exactly one credential kind per request. Cookie + Bearer
 *   together are rejected fail-closed (`dual_credential_rejected`)
 *   before either is trusted — rights are never combined, and a
 *   stale kv_ in the browser cannot widen a human session (or the
 *   reverse). The identity middleware enforces the same rule on
 *   every route; the guard re-checks so human routes stay safe
 *   even if middleware ordering changes.
 * - Bearer-only on a human route is 401: agent/viewer tokens have
 *   their own routes and gain nothing here.
 * - No/invalid session is 401; signed-in but no active membership,
 *   account locked, or Gate A not passed (TOTP enrollment, no
 *   per-session MFA assurance, or the 60-minute inactivity soft
 *   lock) is 403 with a stable identityCode. Ordinary chat needs
 *   no fresh code once assurance exists (ADR-0028).
 * - Mutations (non-GET/HEAD/OPTIONS) additionally require CSRF
 *   origin proof (trusted Origin or same-origin Sec-Fetch-Site),
 *   same rule as invite/member-admin mutations.
 * - On success `request.humanPrincipal` is the tenant-bound
 *   principal; controllers read it via @CurrentHuman().
 */
import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { DUAL_CREDENTIAL_IDENTITY_CODE } from '@kanso-relay/shared';
import { IDENTITY_CONFIG, type IdentityConfig } from './identity-config';
import type { IdentityRequest } from './identity.middleware';
import { IdentityService } from './identity.service';
import { assertCsrfOrigin } from './invite-http';
import { InviteError } from './invite.types';
import { toHumanPrincipal, type HumanPrincipal } from './human-principal';

export interface HumanRequest extends IdentityRequest {
  humanPrincipal?: HumanPrincipal;
}

const SESSION_COOKIE_RE =
  /(?:^|;\s*)(?:__Secure-)?better-auth\.session_token=|(?:^|;\s*)session_token=/;

/** True when the request carries a human session cookie (any value). */
export function hasSessionCookie(
  headers: Record<string, string | string[] | undefined>,
): boolean {
  const cookie = headers.cookie;
  const raw = Array.isArray(cookie) ? cookie.join('; ') : (cookie ?? '');
  return SESSION_COOKIE_RE.test(raw);
}

/** True when an Authorization header is present at all. */
export function hasAuthorizationHeader(
  headers: Record<string, string | string[] | undefined>,
): boolean {
  const value = headers.authorization;
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

export function dualCredentialError(): InviteError {
  return new InviteError(
    HttpStatus.FORBIDDEN,
    DUAL_CREDENTIAL_IDENTITY_CODE,
    'Send either a session cookie or a Bearer token, not both',
  );
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

@Injectable()
export class HumanSessionGuard implements CanActivate {
  constructor(
    private readonly identity: IdentityService,
    @Inject(IDENTITY_CONFIG) private readonly config: IdentityConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<HumanRequest>();
    if (!this.config.enabled) {
      throw new InviteError(
        HttpStatus.NOT_FOUND, 'identity_disabled', 'Not found');
    }
    if (hasAuthorizationHeader(req.headers)) {
      // Bearer on a human route: dual when a cookie rides along,
      // plain wrong-credential otherwise. Never fall through to
      // cookie authority and never combine the two.
      if (hasSessionCookie(req.headers)) throw dualCredentialError();
      throw new InviteError(
        HttpStatus.UNAUTHORIZED,
        'human_session_required',
        'Human session required',
      );
    }
    const session = req.identitySession ?? null;
    if (!session) {
      throw new InviteError(
        HttpStatus.UNAUTHORIZED,
        'human_session_required',
        'Human session required',
      );
    }
    if (!SAFE_METHODS.has(req.method.toUpperCase())) {
      assertCsrfOrigin(req.headers, this.config.trustedOrigins, true);
    }
    const resolved = await this.identity.resolvePrincipal(session);
    const principal = toHumanPrincipal(resolved);
    if (!principal) {
      throw new InviteError(
        HttpStatus.FORBIDDEN,
        resolved.gate.code,
        'Forbidden',
      );
    }
    req.humanPrincipal = principal;
    // A human mutation is genuine activity and moves the soft-lock
    // marker; reads/polls never do (the heartbeat covers those).
    if (!SAFE_METHODS.has(req.method.toUpperCase())) {
      this.identity.touchActivity(session);
    }
    return true;
  }
}

/** `@CurrentHuman()` — principal set by HumanSessionGuard. */
export const CurrentHuman = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): HumanPrincipal | undefined =>
    ctx.switchToHttp().getRequest<HumanRequest>().humanPrincipal,
);
