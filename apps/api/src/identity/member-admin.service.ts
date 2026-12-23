/**
 * Slice 3 member/grant administration service. Every action passes
 * Gate A (verified TOTP + per-session assurance) and mutations
 * Gate B one-shot confirmation (ADR-0028); authority is re-read
 * inside the store transaction. Role/lock changes clear the
 * target's assurance/confirmations and take effect on the next
 * request (membership is read per request); locking also revokes
 * sessions.
 */
import { HttpStatus, Injectable } from '@nestjs/common';
import type { IdentityProvider, IdentitySession } from './identity-provider';
import { IdentityStoreService } from './identity-store.service';
import { IdentityService } from './identity.service';
import type { IdentityClock } from './identity.types';
import { InviteError } from './invite.types';
import {
  parseCreateGrant, parseReasonBody, parseRevokeGrant, parseRoleChange,
  parseThreadPickerQuery,
} from './member-admin.dto';
import {
  memberForbidden, type MemberAdminActor, type MemberAdminStore,
} from './member-admin-store';
import type { MemberAdminCapabilities } from './member-admin.types';

@Injectable()
export class MemberAdminService {
  constructor(
    private readonly provider: IdentityProvider,
    private readonly identity: IdentityService,
    private readonly identityStore: IdentityStoreService,
    private readonly store: MemberAdminStore,
    private readonly clock: IdentityClock,
  ) {}

  private now(): Date { return new Date(this.clock.now()); }

  private async requireManager(
    session: IdentitySession | null,
  ): Promise<MemberAdminActor> {
    const principal = await this.identity.resolvePrincipal(session);
    if (!principal.membership) {
      throw new InviteError(HttpStatus.FORBIDDEN, 'no_membership',
        'No organization membership');
    }
    if (principal.membership.role !== 'owner' &&
        principal.membership.role !== 'admin') {
      throw memberForbidden();
    }
    if (!principal.gate.ok) {
      throw new InviteError(HttpStatus.FORBIDDEN, principal.gate.code,
        'Step-up required');
    }
    return {
      organizationId: principal.membership.organizationId,
      userId: principal.session.userId,
      role: principal.membership.role,
    };
  }

  async capabilities(
    session: IdentitySession | null,
  ): Promise<MemberAdminCapabilities> {
    const actor = await this.requireManager(session);
    return {
      role: actor.role,
      organizationId: actor.organizationId,
      canManageMembers: true,
      canInviteAdmin: actor.role === 'owner',
      canManageGrants: actor.role === 'owner',
      delegatedGrantAdmin: false,
    };
  }

  async listThreads(session: IdentitySession | null,
    raw: Record<string, string | undefined>) {
    const actor = await this.requireManager(session);
    return this.store.listThreads(actor, parseThreadPickerQuery(raw));
  }

  async listMemberGrants(session: IdentitySession | null, userId: string) {
    const actor = await this.requireManager(session);
    return { grants: await this.store.listMemberGrants(actor, userId, this.now()) };
  }

  async listThreadViewers(session: IdentitySession | null, threadId: string) {
    const actor = await this.requireManager(session);
    return {
      viewers: await this.store.listThreadViewers(actor, threadId, this.now()),
      canManageViewers: actor.role === 'owner',
    };
  }

  async createGrant(session: IdentitySession | null, userId: string,
    body: unknown) {
    const actor = await this.requireManager(session);
    const dto = parseCreateGrant(body, this.now());
    return this.store.createGrant({
      actor, userId, threadId: dto.threadId, reason: dto.reason,
      expiresAt: dto.expiresAt, now: this.now(),
    });
  }

  async revokeGrant(session: IdentitySession | null, userId: string,
    grantId: string, body: unknown) {
    const actor = await this.requireManager(session);
    const dto = parseRevokeGrant(body);
    return this.store.revokeGrant({
      actor, userId, grantId, reason: dto.reason,
      acknowledgeLastGrant: dto.acknowledgeLastGrant, now: this.now(),
    });
  }

  async changeRole(session: IdentitySession | null, userId: string,
    body: unknown) {
    const actor = await this.requireManager(session);
    const dto = parseRoleChange(body);
    const result = await this.store.changeRole({
      actor, userId, role: dto.role, reason: dto.reason, now: this.now(),
    });
    this.identityStore.sessionGate.clearUserAssurance(userId);
    return result;
  }

  async setLocked(session: IdentitySession | null, userId: string,
    locked: boolean, body: unknown) {
    const actor = await this.requireManager(session);
    const dto = parseReasonBody(body);
    const result = await this.store.setLocked({
      actor, userId, locked, reason: dto.reason, now: this.now(),
    });
    this.identityStore.sessionGate.clearUserAssurance(userId);
    let revokedSessions = 0;
    if (locked) revokedSessions = await this.revokeAllSessions(userId);
    return { ...result, revokedSessions };
  }

  async revokeMemberSessions(session: IdentitySession | null,
    userId: string, body: unknown) {
    const actor = await this.requireManager(session);
    const dto = parseReasonBody(body);
    // Validate target authority/tenant before touching the
    // provider: a forbidden or cross-tenant target must not even
    // list sessions. Begin revalidates in the snapshot tx below.
    await this.store.validateSessionRevokeTarget(actor, userId);
    // Snapshot session ids before any provider effect; begin
    // stores them hashed with the intent. The completion count is
    // then derivable from durable state (snapshot minus still
    // present) even if every progress/fail write after a provider
    // revoke is lost to an outage. A failed begin (authority lost,
    // audit failure) revokes zero sessions. An open operation is
    // org + target scoped, so any authorized manager reconciles
    // one stranded by an originator who lost authority.
    const sessions = await this.provider.listDeviceSessions(userId, '');
    const operation = await this.store.beginSessionRevoke({
      actor, userId, reason: dto.reason, now: this.now(),
      sessionIds: sessions.map((s) => s.sessionId),
    });
    let unrecorded = 0;
    try {
      for (const device of sessions) {
        if (await this.provider.revokeDeviceSession(userId,
          device.sessionId)) {
          unrecorded += 1;
          this.identityStore.sessionGate.clearSession(device.sessionId);
          // Best effort only: the durable snapshot, not this
          // progress write, guarantees the audit count.
          await this.store.recordSessionRevokeProgress({
            actor, userId, intentId: operation.intentId,
            revokedCount: unrecorded, now: this.now(),
          }).then(() => { unrecorded = 0; }).catch(() => undefined);
        }
      }
    } catch (error) {
      await this.store.failSessionRevoke({
        actor, userId, intentId: operation.intentId,
        revokedCount: unrecorded,
        error: error instanceof Error
          ? `${error.name}: ${error.message}` : String(error),
        now: this.now(),
      }).catch(() => undefined);
      throw error;
    }
    this.identityStore.sessionGate.clearUserAssurance(userId);
    const remaining = await this.provider.listDeviceSessions(userId, '');
    const { revokedCount } = await this.store.completeSessionRevoke({
      actor, userId, intentId: operation.intentId,
      remainingSessionIds: remaining.map((s) => s.sessionId),
      reason: dto.reason, now: this.now(),
    });
    return { userId, revokedSessions: revokedCount };
  }

  private async revokeAllSessions(userId: string): Promise<number> {
    const sessions = await this.provider.listDeviceSessions(userId, '');
    let revoked = 0;
    for (const device of sessions) {
      if (await this.provider.revokeDeviceSession(userId, device.sessionId)) {
        revoked += 1;
        this.identityStore.sessionGate.clearSession(device.sessionId);
      }
    }
    return revoked;
  }
}
