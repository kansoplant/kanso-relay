/**
 * Session code-entry actions (ADR-0028): Gate A step-up and
 * soft-lock unlock, genuine-activity heartbeat, Gate B sensitive
 * confirmation issuance, and email sign-in code completion.
 * Split from IdentityService by responsibility (ES-22); principal
 * resolution and audit stay there. Audit is metadata-only:
 * method/action/result, never codes, tokens or content.
 */
import { HttpStatus, Injectable } from '@nestjs/common';
import {
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
} from '../common/errors';
import { SENSITIVE_ACTIONS } from './endpoint-matrix';
import type { IdentityProvider, IdentitySession } from './identity-provider';
import { IdentityStoreService } from './identity-store.service';
import {
  SESSION_IDLE_LOCK_MS,
  systemClock,
  type IdentityClock,
  type MfaMethod,
} from './identity.types';
import { IdentityService } from './identity.service';
import { InviteRateLimiter } from './invite-http';
import { InviteError } from './invite.types';

type Headers = Record<string, string | string[] | undefined>;

/** Failed code entries before a temporary lockout (per user). */
const CODE_FAILURE_LIMIT = 10;
const CODE_FAILURE_WINDOW_MS = 10 * 60_000;
/** Heartbeat budget per session (client throttles to ~30s). */
const HEARTBEAT_LIMIT = 30;
const HEARTBEAT_WINDOW_MS = 60_000;

@Injectable()
export class SessionActionsService {
  private readonly limiter: InviteRateLimiter;
  private readonly codeFailures = new Map<
    string, { count: number; windowStart: number }>();

  constructor(
    private readonly provider: IdentityProvider,
    private readonly store: IdentityStoreService,
    private readonly identity: IdentityService,
    private readonly clock: IdentityClock = systemClock,
  ) {
    this.limiter = new InviteRateLimiter(clock);
  }

  /**
   * POST /identity/session/activity — heartbeat from genuine user
   * activity only (click/key/scroll in the client, CSRF-checked by
   * middleware, rate-limited here). Background polls never call
   * this, so an open-but-idle tab still soft-locks at 60 minutes.
   * A locked session is reported, never unlocked, by heartbeat.
   */
  async heartbeat(session: IdentitySession | null) {
    const principal = await this.identity.resolvePrincipal(session);
    if (principal.gate.code === 'session_locked_inactivity') {
      throw new ForbiddenError('Session locked', {
        identityCode: 'session_locked_inactivity',
      });
    }
    this.limiter.check(
      `heartbeat:${principal.session.sessionId}`,
      HEARTBEAT_LIMIT, HEARTBEAT_WINDOW_MS,
    );
    this.identity.touchActivity(principal.session);
    return {
      ok: true,
      idleLockMinutes: SESSION_IDLE_LOCK_MS / 60_000,
    };
  }

  /**
   * POST /identity/step-up — prove Relay TOTP once for this
   * session (Gate A assurance). Also the enrollment-completion
   * proof: the library rotates the session then, and assurance
   * binds to the post-rotation session id.
   */
  async stepUp(
    session: IdentitySession | null,
    headers: Headers,
    code: string,
    method: MfaMethod,
  ): Promise<{ setCookies: string[] }> {
    return this.verifyAndAssure(session, headers, code, method, 'step_up');
  }

  /**
   * POST /identity/session/unlock — same proof, audited as a
   * soft-lock unlock when the session was locked. Unlocking mints
   * fresh Gate A assurance for the same session; the library does
   * not rotate an existing session on code verify, so other tabs
   * of this session share the unlocked state (ADR-0028).
   */
  async unlock(
    session: IdentitySession | null,
    headers: Headers,
    code: string,
    method: MfaMethod,
  ): Promise<{ setCookies: string[] }> {
    return this.verifyAndAssure(session, headers, code, method, 'unlock');
  }

  private async verifyAndAssure(
    session: IdentitySession | null,
    headers: Headers,
    code: string,
    method: MfaMethod,
    via: 'step_up' | 'unlock',
  ): Promise<{ setCookies: string[] }> {
    const principal = await this.identity.resolvePrincipal(session);
    const membership = this.identity.requireActiveMember(principal);
    const wasLocked =
      principal.gate.code === 'session_locked_inactivity';
    const verified = await this.verifyCode(
      principal.session, headers, code, method);
    this.store.sessionGate.migrateSession(
      principal.session.sessionId, verified.sessionId);
    this.store.recordAssurance(verified.sessionId, {
      userId: principal.session.userId,
      organizationId: membership.organizationId,
      role: membership.role,
      method,
    });
    await this.identity.record(principal.session.userId, membership.organizationId,
      wasLocked ? 'identity.session_unlocked' : 'identity.step_up',
      { method, via, gate: 'session' });
    return { setCookies: verified.setCookies };
  }

  /**
   * POST /identity/sign-in/verify-code — completes the library
   * two-factor challenge issued after email+password sign-in when
   * TOTP is already enabled (no session exists yet, only the
   * challenge cookie). The verified code is Gate A assurance too,
   * so the user enters it once, like Google + step-up.
   */
  async verifySignInCode(
    headers: Headers,
    code: string,
    method: MfaMethod,
  ): Promise<{ setCookies: string[] }> {
    this.assertCodeShape(code);
    const result = await this.provider.verifyTotp(headers, code, method);
    if (!result.ok || !result.session) {
      throw new UnauthorizedError('Verification code rejected', {
        identityCode: 'totp_rejected',
      });
    }
    const principal = await this.identity.resolvePrincipal(result.session);
    if (principal.membership?.status === 'active') {
      this.store.recordAssurance(result.session.sessionId, {
        userId: result.session.userId,
        organizationId: principal.membership.organizationId,
        role: principal.membership.role,
        method,
      });
      await this.identity.record(result.session.userId,
        principal.membership.organizationId, 'identity.step_up',
        { method, via: 'email_sign_in', gate: 'session' });
    }
    return { setCookies: result.setCookies };
  }

  /**
   * POST /identity/sensitive-confirmations — Gate B issuance.
   * Requires Gate A already passed; verifies the code in place and
   * mints a one-shot confirmation bound to user/session/org/role/
   * action/payload digest, expiring within 2 minutes. The client
   * then retries the identical sensitive request exactly once.
   */
  async confirmSensitive(
    session: IdentitySession | null,
    headers: Headers,
    input: {
      code: string;
      method: MfaMethod;
      action: string;
      payloadDigest: string;
    },
  ): Promise<{ setCookies: string[]; expiresAt: string }> {
    const principal = await this.identity.resolvePrincipal(session);
    const membership = this.identity.requireActiveMember(principal);
    if (!principal.gate.ok) {
      throw new ForbiddenError('Step-up required', {
        identityCode: principal.gate.code,
      });
    }
    if (!SENSITIVE_ACTIONS.has(input.action) ||
        !/^[0-9a-f]{64}$/.test(input.payloadDigest)) {
      throw new ValidationError('action is invalid', { field: 'action' });
    }
    let verified;
    try {
      verified = await this.verifyCode(
        principal.session, headers, input.code, input.method);
    } catch (error) {
      await this.identity.record(principal.session.userId,
        membership.organizationId, 'identity.sensitive_confirmation',
        { action: input.action, result: 'rejected', method: input.method });
      throw error;
    }
    this.store.sessionGate.migrateSession(
      principal.session.sessionId, verified.sessionId);
    // The code just proved the factor again: refresh assurance.
    this.store.recordAssurance(verified.sessionId, {
      userId: principal.session.userId,
      organizationId: membership.organizationId,
      role: membership.role,
      method: input.method,
    });
    const { expiresAt } = this.store.sessionGate.createConfirmation({
      userId: principal.session.userId,
      sessionId: verified.sessionId,
      organizationId: membership.organizationId,
      role: membership.role,
      action: input.action,
      payloadDigest: input.payloadDigest,
    });
    await this.identity.record(principal.session.userId,
      membership.organizationId, 'identity.sensitive_confirmation',
      { action: input.action, result: 'granted', method: input.method });
    return {
      setCookies: verified.setCookies,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private assertCodeShape(code: string): void {
    if (!code || typeof code !== 'string' || code.length > 32) {
      throw new ValidationError('code is required', { field: 'code' });
    }
  }

  /**
   * Provider code verify with failure lockout: the library only
   * lockouts sign-in challenges, so Relay counts failed step-up /
   * unlock / confirmation codes per user (10 in 10 minutes locks
   * code entry temporarily; success resets). Legitimate repeated
   * sensitive actions are never throttled.
   */
  private async verifyCode(
    session: IdentitySession,
    headers: Headers,
    code: string,
    method: MfaMethod,
  ): Promise<{ sessionId: string; setCookies: string[] }> {
    this.assertCodeShape(code);
    const now = this.clock.now();
    const failures = this.codeFailures.get(session.userId);
    if (failures && now - failures.windowStart < CODE_FAILURE_WINDOW_MS &&
        failures.count >= CODE_FAILURE_LIMIT) {
      throw new InviteError(
        HttpStatus.TOO_MANY_REQUESTS, 'rate_limited',
        'Too many incorrect codes; wait and try again',
        {
          retryAfterSeconds: Math.max(1, Math.ceil(
            (failures.windowStart + CODE_FAILURE_WINDOW_MS - now) / 1000)),
        },
      );
    }
    const result = await this.provider.verifyTotp(headers, code, method);
    if (!result.ok || !result.session) {
      if (!failures || now - failures.windowStart >= CODE_FAILURE_WINDOW_MS) {
        this.codeFailures.set(session.userId, { count: 1, windowStart: now });
      } else {
        failures.count += 1;
      }
      throw new UnauthorizedError('Verification code rejected', {
        identityCode: 'totp_rejected',
      });
    }
    this.codeFailures.delete(session.userId);
    return {
      sessionId: result.session.sessionId,
      setCookies: result.setCookies,
    };
  }

}
