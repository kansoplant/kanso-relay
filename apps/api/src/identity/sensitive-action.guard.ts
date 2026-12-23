/**
 * Gate B (ADR-0028): sensitive-action confirmation.
 *
 * A handler decorated with `@SensitiveAction('audit-logs.view')`
 * runs only when a one-shot confirmation exists for exactly this
 * user + session + organization + role + action + payload digest.
 * The first attempt (no confirmation) is rejected with
 * `sensitive_confirmation_required` plus the action id and the
 * server-computed payload digest; the UI shows the code box in
 * place, mints the confirmation via POST
 * /identity/sensitive-confirmations, and retries the identical
 * request, which the guard then consumes exactly once. Replay,
 * expiry (>2 minutes), or a changed payload/role/org/session all
 * fail closed with the same stable code and no partial execution.
 *
 * Confirmation is required exactly when the account has verified
 * TOTP (always true for Owner/Admin past Gate A, and for
 * Participant/Monitor who enrolled). A non-privileged account
 * without TOTP keeps the pre-existing bar (session, plus current
 * password where the profile service demands it) — the lock/gate
 * policy does not force Relay TOTP on those roles.
 *
 * Must run after HumanSessionGuard, which sets the principal.
 */
import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { HumanRequest } from './human-session.guard';
import { IdentityStoreService } from './identity-store.service';
import { InviteError } from './invite.types';

export const SENSITIVE_ACTION_KEY = 'kanso:sensitive-action';

/** Mark a handler as Gate B sensitive with its stable action id. */
export const SensitiveAction = (action: string) =>
  SetMetadata(SENSITIVE_ACTION_KEY, action);

@Injectable()
export class SensitiveActionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly store: IdentityStoreService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const action = this.reflector.getAllAndOverride<string>(
      SENSITIVE_ACTION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!action) return true;
    const req = context.switchToHttp().getRequest<HumanRequest>();
    const principal = req.humanPrincipal;
    if (!principal) {
      // HumanSessionGuard must run first; without a principal this
      // route has no authority at all.
      throw new InviteError(
        HttpStatus.UNAUTHORIZED,
        'human_session_required',
        'Human session required',
      );
    }
    if (!principal.totpVerified) return true;
    const gate = this.store.sessionGate;
    const payloadDigest = gate.payloadDigest(
      action,
      req.method,
      req.params ?? {},
      req.query ?? {},
      req.body ?? null,
    );
    const consumed = gate.consumeConfirmation({
      userId: principal.userId,
      sessionId: principal.sessionId,
      organizationId: principal.organizationId,
      role: principal.role,
      action,
      payloadDigest,
    });
    if (!consumed) {
      throw new InviteError(
        HttpStatus.FORBIDDEN,
        'sensitive_confirmation_required',
        'Enter your two-factor code to confirm this action',
        { action, payloadDigest },
      );
    }
    // A confirmed sensitive action is genuine user activity.
    gate.touchActivity(principal.sessionId, principal.userId);
    return true;
  }
}
