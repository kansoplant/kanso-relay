/**
 * Session gate state (ADR-0028): Gate A per-session MFA assurance,
 * the 60-minute inactivity soft lock, and Gate B one-shot
 * action-bound sensitive confirmations.
 *
 * State is server-side and in-memory by design, like the step-up
 * proofs it replaces: a restart clears assurance, activity markers
 * and confirmations, and privileged users simply prove TOTP once
 * again (fail-closed). Nothing here is derived from client claims;
 * assurance is written only after the provider verifies a code,
 * and it is bound to session + user + organization + role — never
 * to the account-level `totpVerified` flag, so a fresh Google
 * session of an Owner/Admin starts with no assurance.
 *
 * The soft lock applies to sessions that carry (or must carry)
 * MFA assurance: privileged roles, and any role that proved TOTP
 * in this session. A Participant/Monitor without TOTP is not
 * forced into Relay TOTP by the lock (policy unchanged); they
 * have no code to unlock with, so their session is not soft-locked.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  SENSITIVE_CONFIRMATION_TTL_MS,
  SESSION_IDLE_LOCK_MS,
  isPrivilegedRole,
  systemClock,
  type IdentityClock,
  type MfaAssurance,
  type MfaMethod,
  type OrganizationRole,
} from './identity.types';

export interface SessionGateState {
  userId: string;
  assurance: MfaAssurance | null;
  lastActivityAt: number;
  locked: boolean;
}

/** Binding a Gate B confirmation is minted for and consumed by. */
export interface SensitiveBinding {
  userId: string;
  sessionId: string;
  organizationId: string;
  role: OrganizationRole;
  action: string;
  payloadDigest: string;
}

interface PendingConfirmation extends SensitiveBinding {
  nonce: string;
  expiresAt: number;
}

/** Canonical JSON (sorted keys) so digest input is order-stable. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
    .join(',')}}`;
}

export class SessionGateService {
  private readonly sessions = new Map<string, SessionGateState>();
  private readonly confirmations = new Map<string, PendingConfirmation>();
  /**
   * Per-process HMAC key for payload digests: a digest handed to
   * the client (so it can ask for a confirmation bound to exactly
   * that payload) reveals nothing about the payload, including
   * password fields inside it.
   */
  private readonly digestKey = randomBytes(32);

  constructor(private readonly clock: IdentityClock = systemClock) {}

  now(): number {
    return this.clock.now();
  }

  /**
   * Baseline activity marker for a session first seen by the gate
   * (fresh sign-in, or first request after a restart). Existing
   * markers are never moved here — reads and polls do not count
   * as activity.
   */
  ensureSession(sessionId: string, userId: string): SessionGateState {
    let state = this.sessions.get(sessionId);
    if (!state || state.userId !== userId) {
      state = {
        userId,
        assurance: null,
        lastActivityAt: this.clock.now(),
        locked: false,
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  state(sessionId: string): SessionGateState | null {
    return this.sessions.get(sessionId) ?? null;
  }

  /** Record Gate A assurance after a verified code; unlocks too. */
  recordAssurance(
    sessionId: string,
    input: {
      userId: string;
      organizationId: string;
      role: OrganizationRole;
      method: MfaMethod;
    },
  ): void {
    const state = this.ensureSession(sessionId, input.userId);
    state.assurance = {
      mfaVerifiedAt: this.clock.now(),
      mfaMethod: input.method,
      userId: input.userId,
      organizationId: input.organizationId,
      role: input.role,
    };
    state.locked = false;
    state.lastActivityAt = this.clock.now();
  }

  /** Assurance for exactly this session/user/org/role, if present. */
  hasAssurance(
    sessionId: string,
    userId: string,
    organizationId: string,
    role: OrganizationRole,
  ): boolean {
    const assurance = this.sessions.get(sessionId)?.assurance;
    return (
      assurance != null &&
      assurance.userId === userId &&
      assurance.organizationId === organizationId &&
      assurance.role === role
    );
  }

  /**
   * Evaluate the inactivity soft lock for one request. Returns
   * 'locked' when the session is (or just became) soft-locked;
   * `justLocked` marks the transition request so the caller can
   * audit it exactly once. Locking clears assurance and pending
   * confirmations: unlocking requires a fresh code.
   */
  checkInactivity(input: {
    sessionId: string;
    userId: string;
    role: OrganizationRole;
    totpVerified: boolean;
  }): { locked: boolean; justLocked: boolean } {
    const state = this.ensureSession(input.sessionId, input.userId);
    if (state.locked) return { locked: true, justLocked: false };
    const lockable =
      state.assurance !== null ||
      (isPrivilegedRole(input.role) && input.totpVerified);
    if (!lockable) return { locked: false, justLocked: false };
    if (this.clock.now() - state.lastActivityAt < SESSION_IDLE_LOCK_MS) {
      return { locked: false, justLocked: false };
    }
    state.locked = true;
    state.assurance = null;
    this.clearConfirmationsForSession(input.sessionId);
    return { locked: true, justLocked: true };
  }

  /**
   * Genuine user activity (heartbeat / human mutation). Never
   * unlocks: a locked session stays locked until a code is proved.
   */
  touchActivity(sessionId: string, userId: string): boolean {
    const state = this.ensureSession(sessionId, userId);
    if (state.locked) return false;
    state.lastActivityAt = this.clock.now();
    return true;
  }

  isLocked(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.locked === true;
  }

  /** Clear assurance + confirmations, keep activity/lock state. */
  clearAssurance(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state) state.assurance = null;
    this.clearConfirmationsForSession(sessionId);
  }

  clearUserAssurance(userId: string): void {
    for (const [sessionId, state] of this.sessions) {
      if (state.userId === userId) this.clearAssurance(sessionId);
    }
    for (const [nonce, pending] of this.confirmations) {
      if (pending.userId === userId) this.confirmations.delete(nonce);
    }
  }

  /** Drop every trace of a session (sign-out, revoke, cap). */
  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.clearConfirmationsForSession(sessionId);
  }

  clearUserSessions(userId: string, exceptSessionId?: string): void {
    for (const [sessionId, state] of this.sessions) {
      if (state.userId === userId && sessionId !== exceptSessionId) {
        this.clearSession(sessionId);
      }
    }
  }

  /**
   * Move gate state across a library session rotation (enrollment
   * completion, password change): the old session id is dead, so
   * its state and confirmations must not linger under it.
   */
  migrateSession(oldSessionId: string, newSessionId: string): void {
    if (oldSessionId === newSessionId) return;
    const state = this.sessions.get(oldSessionId);
    if (state) {
      this.sessions.delete(oldSessionId);
      if (!this.sessions.has(newSessionId)) {
        this.sessions.set(newSessionId, state);
      }
    }
    for (const confirmation of this.confirmations.values()) {
      if (confirmation.sessionId === oldSessionId) {
        confirmation.sessionId = newSessionId;
      }
    }
  }

  // ---- Gate B: one-shot action-bound confirmations ----------------

  /**
   * Digest of exactly one attempted sensitive request. The guard
   * computes it from the real method/params/query/body; the client
   * only echoes it back when asking for a confirmation, so it
   * cannot widen the binding to a different payload.
   */
  payloadDigest(
    action: string,
    method: string,
    params: unknown,
    query: unknown,
    body: unknown,
  ): string {
    return createHmac('sha256', this.digestKey)
      .update(canonical({ action, method: method.toUpperCase(), params, query, body: body ?? null }))
      .digest('hex');
  }

  createConfirmation(binding: SensitiveBinding): { expiresAt: number } {
    this.pruneConfirmations();
    // One pending confirmation per exact binding: re-asking after
    // a wrong code replaces, never stacks, usable confirmations.
    for (const [nonce, pending] of this.confirmations) {
      if (this.matches(pending, binding)) this.confirmations.delete(nonce);
    }
    const expiresAt = this.clock.now() + SENSITIVE_CONFIRMATION_TTL_MS;
    const nonce = randomUUID();
    this.confirmations.set(nonce, { ...binding, nonce, expiresAt });
    return { expiresAt };
  }

  /**
   * Consume a confirmation for exactly this binding. One-shot:
   * a match is deleted whether or not the action then succeeds,
   * and replay, expiry, or any binding mismatch fails closed.
   */
  consumeConfirmation(binding: SensitiveBinding): boolean {
    this.pruneConfirmations();
    for (const [nonce, pending] of this.confirmations) {
      if (!this.matches(pending, binding)) continue;
      this.confirmations.delete(nonce);
      return pending.expiresAt > this.clock.now();
    }
    return false;
  }

  private matches(
    pending: PendingConfirmation,
    binding: SensitiveBinding,
  ): boolean {
    return (
      pending.userId === binding.userId &&
      pending.sessionId === binding.sessionId &&
      pending.organizationId === binding.organizationId &&
      pending.role === binding.role &&
      pending.action === binding.action &&
      pending.payloadDigest === binding.payloadDigest
    );
  }

  private clearConfirmationsForSession(sessionId: string): void {
    for (const [nonce, pending] of this.confirmations) {
      if (pending.sessionId === sessionId) this.confirmations.delete(nonce);
    }
  }

  private pruneConfirmations(): void {
    const now = this.clock.now();
    for (const [nonce, pending] of this.confirmations) {
      if (pending.expiresAt <= now) this.confirmations.delete(nonce);
    }
  }
}
