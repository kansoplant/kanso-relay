/**
 * Slice 3 member/grant administration service. Every action passes
 * the privileged gate (verified TOTP + fresh step-up); authority is
 * re-read inside the store transaction. Role/lock changes clear the
 * target's step-up proofs and take effect on the next request
 * (membership is read per request); locking also revokes sessions.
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
    this.identityStore.clearUserStepUps(userId);
    return result;
  }

  async setLocked(session: IdentitySession | null, userId: string,
    locked: boolean, body: unknown) {
    const actor = await this.requireManager(session);
    const dto = parseReasonBody(body);
    const result = await this.store.setLocked({
      actor, userId, locked, reason: dto.reason, now: this.now(),
    });
    this.identityStore.clearUserStepUps(userId);
    let revokedSessions = 0;
    if (locked) revokedSessions = await this.revokeAllSessions(userId);
    return { ...result, revokedSessions };
  }

  async revokeMemberSessions(session: IdentitySession | null,
    userId: string, body: unknown) {
    const actor = await this.requireManager(session);
    const dto = parseReasonBody(body);
    // Intent first: the store locks actor+target, revalidates
    // authority (active owner/admin, canManageMember, not self)
    // and audits the intent in that transaction. Provider sessions
    // are touched only after it commits — a failed intent (lost
    // race, audit failure) revokes zero sessions.
    const { intentId } = await this.store.beginSessionRevoke({
      actor, userId, reason: dto.reason, now: this.now(),
    });
    const revoked = await this.revokeAllSessions(userId);
    this.identityStore.clearUserStepUps(userId);
    await this.store.completeSessionRevoke({
      actor, userId, intentId, revokedCount: revoked,
      reason: dto.reason, now: this.now(),
    });
    return { userId, revokedSessions: revoked };
  }

  private async revokeAllSessions(userId: string): Promise<number> {
    const sessions = await this.provider.listDeviceSessions(userId, '');
    let revoked = 0;
    for (const device of sessions) {
      if (await this.provider.revokeDeviceSession(userId, device.sessionId)) {
        revoked += 1;
        this.identityStore.clearStepUp(device.sessionId);
      }
    }
    return revoked;
  }
}
