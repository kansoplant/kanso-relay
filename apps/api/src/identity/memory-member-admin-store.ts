/**
 * Memory member/grant store (tests only). Serialized on the invite
 * store mutex; memberships live in IdentityStoreService, activated
 * grants + seeded threads in MemoryInviteStore — the same objects
 * invite acceptance writes, so semantics mirror PostgreSQL.
 */
import { randomUUID } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { IdentityStoreService } from './identity-store.service';
import type { OrganizationMembership } from './identity.types';
import { threadNotFound } from './invite-store';
import { InviteError } from './invite.types';
import {
  canManageMember, grantForbidden, grantNotFound, memberForbidden,
  memberNotFound,
  type MemberAdminActor, type MemberAdminStore,
} from './member-admin-store';
import {
  MemorySessionRevokeOperation,
} from './memory-session-revoke-operation';
import type { ThreadPickerQuery } from './member-admin.dto';
import type {
  GrantRevokeResult, HumanGrantDto, MemberMutationResult,
  ThreadPickerPage, ThreadViewerDto,
} from './member-admin.types';
import type { MemoryInviteStore } from './memory-invite-store';

type GrantRow = MemoryInviteStore['activatedGrants'][number];

export class MemoryMemberAdminStore implements MemberAdminStore {
  readonly kind = 'memory' as const;
  private audits: ReturnType<MemberAdminStore['auditLog']> = [];
  private readonly sessionRevoke = new MemorySessionRevokeOperation({
    runExclusive: (fn) => this.inviteStore.runExclusive(fn),
    actorMembership: (actor) => this.actorMembership(actor),
    target: (actor, userId) => this.target(actor, userId),
    audit: (actor, action, targetType, targetId, metadata, now) =>
      this.audit(actor, action, targetType, targetId, metadata, now),
  });

  constructor(
    private readonly identityStore: IdentityStoreService,
    private readonly inviteStore: MemoryInviteStore,
  ) {}

  auditLog() { return [...this.audits]; }

  private audit(actor: MemberAdminActor, action: string,
    targetType: string, targetId: string,
    metadata: Record<string, unknown> | null, now: Date): void {
    this.audits.push({
      tenantId: actor.organizationId, actor: `human:${actor.userId}`,
      action, targetType, targetId, metadata, at: now.toISOString(),
    });
  }

  private async actorMembership(
    actor: MemberAdminActor,
  ): Promise<OrganizationMembership> {
    const membership = await this.identityStore.getMembership(
      actor.organizationId, actor.userId);
    if (!membership || membership.status !== 'active' ||
        (membership.role !== 'owner' && membership.role !== 'admin')) {
      throw memberForbidden();
    }
    return membership;
  }

  private async target(
    actor: MemberAdminActor, userId: string,
  ): Promise<OrganizationMembership> {
    const membership = await this.identityStore.getMembership(
      actor.organizationId, userId);
    if (!membership) throw memberNotFound();
    return membership;
  }

  private activeGrants(org: string, userId: string, now: Date): GrantRow[] {
    return this.inviteStore.activatedGrants.filter((g) =>
      g.organizationId === org && g.userId === userId &&
      g.revokedAt === null &&
      (g.expiresAt === null || g.expiresAt.getTime() > now.getTime()));
  }

  private toDto(grant: GrantRow, now: Date): HumanGrantDto {
    const meta = this.inviteStore.threadMeta.get(grant.threadId);
    return {
      id: grant.id, userId: grant.userId, threadId: grant.threadId,
      threadTitle: meta?.title ?? null, threadKind: meta?.kind ?? null,
      grantedByUserId: grant.grantedByUserId, reason: grant.reason,
      expiresAt: grant.expiresAt?.toISOString() ?? null,
      revokedAt: grant.revokedAt?.toISOString() ?? null,
      createdAt: grant.createdAt.toISOString(),
      active: grant.revokedAt === null &&
        (grant.expiresAt === null || grant.expiresAt.getTime() > now.getTime()),
    };
  }

  async listThreads(
    actor: MemberAdminActor, query: ThreadPickerQuery,
  ): Promise<ThreadPickerPage> {
    const membership = await this.actorMembership(actor);
    if (membership.role !== 'owner') throw grantForbidden();
    const needle = query.query.toLowerCase();
    const rows = [...this.inviteStore.threadMeta.entries()]
      .filter(([id]) =>
        this.inviteStore.threadOrganization(id) === actor.organizationId)
      .map(([id, meta]) => ({ id, ...meta }))
      .filter((t) => query.kind === null || t.kind === query.kind)
      .filter((t) => !needle || t.title.toLowerCase().includes(needle) ||
        t.members.some((m) => m.handle.toLowerCase().includes(needle) ||
          (m.displayName ?? '').toLowerCase().includes(needle)))
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    return {
      total: rows.length, limit: query.limit, offset: query.offset,
      threads: rows.slice(query.offset, query.offset + query.limit).map((t) => ({
        id: t.id, kind: t.kind, title: t.title,
        memberCount: t.members.length, members: t.members,
        updatedAt: t.updatedAt.toISOString(),
      })),
    };
  }

  async listMemberGrants(actor: MemberAdminActor, userId: string, now: Date) {
    await this.actorMembership(actor);
    await this.target(actor, userId);
    return this.inviteStore.activatedGrants
      .filter((g) => g.organizationId === actor.organizationId &&
        g.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((g) => this.toDto(g, now));
  }

  async listThreadViewers(
    actor: MemberAdminActor, threadId: string, now: Date,
  ): Promise<ThreadViewerDto[]> {
    await this.actorMembership(actor);
    if (this.inviteStore.threadOrganization(threadId) !== actor.organizationId) {
      throw threadNotFound();
    }
    const grants = this.inviteStore.activatedGrants.filter((g) =>
      g.organizationId === actor.organizationId && g.threadId === threadId &&
      g.revokedAt === null);
    const viewers: ThreadViewerDto[] = [];
    for (const grant of grants) {
      const membership = await this.identityStore.getMembership(
        actor.organizationId, grant.userId);
      viewers.push({
        ...this.toDto(grant, now), email: null, displayName: null,
        role: membership?.role ?? null,
      });
    }
    return viewers;
  }

  async createGrant(input: Parameters<MemberAdminStore['createGrant']>[0]) {
    return this.inviteStore.runExclusive(async () => {
      const actor = await this.actorMembership(input.actor);
      if (actor.role !== 'owner') throw grantForbidden();
      if (input.userId === input.actor.userId) {
        throw new InviteError(HttpStatus.FORBIDDEN, 'grant_self_forbidden',
          'You cannot grant view access to yourself');
      }
      const target = await this.target(input.actor, input.userId);
      if (target.status !== 'active') {
        throw new InviteError(HttpStatus.CONFLICT, 'member_locked',
          'Locked members cannot receive view grants');
      }
      // Explicit grant to another Owner is allowed (human threads
      // need it); self-grant above stays forbidden.
      if (this.inviteStore.threadOrganization(input.threadId) !==
          input.actor.organizationId) throw threadNotFound();
      const existing = this.activeGrants(
        input.actor.organizationId, input.userId, input.now)
        .find((g) => g.threadId === input.threadId);
      if (existing) {
        throw new InviteError(HttpStatus.CONFLICT, 'grant_already_active',
          'An active view grant already exists for this thread');
      }
      // Expired-but-not-revoked rows settle so a fresh grant can issue.
      for (const grant of this.inviteStore.activatedGrants) {
        if (grant.organizationId === input.actor.organizationId &&
            grant.userId === input.userId &&
            grant.threadId === input.threadId && grant.revokedAt === null) {
          grant.revokedAt = grant.expiresAt ?? input.now;
        }
      }
      const grant: GrantRow = {
        id: randomUUID(), organizationId: input.actor.organizationId,
        userId: input.userId, threadId: input.threadId,
        expiresAt: input.expiresAt, grantedByUserId: input.actor.userId,
        reason: input.reason, revokedAt: null, revokedByUserId: null,
        createdAt: input.now,
      };
      this.inviteStore.activatedGrants.push(grant);
      this.audit(input.actor, 'identity.thread_grant_created', 'thread',
        input.threadId,
        { userId: input.userId, reason: input.reason,
          expiresAt: input.expiresAt.toISOString() }, input.now);
      return this.toDto(grant, input.now);
    });
  }

  async revokeGrant(
    input: Parameters<MemberAdminStore['revokeGrant']>[0],
  ): Promise<GrantRevokeResult> {
    return this.inviteStore.runExclusive(async () => {
      const actor = await this.actorMembership(input.actor);
      if (actor.role !== 'owner') throw grantForbidden();
      const target = await this.target(input.actor, input.userId);
      const grant = this.inviteStore.activatedGrants.find((g) =>
        g.id === input.grantId &&
        g.organizationId === input.actor.organizationId &&
        g.userId === input.userId && g.revokedAt === null);
      if (!grant) throw grantNotFound();
      const active = this.activeGrants(
        input.actor.organizationId, input.userId, input.now);
      const isLast = target.role === 'monitor' && active.length === 1 &&
        active[0].id === grant.id;
      if (isLast && !input.acknowledgeLastGrant) {
        throw new InviteError(HttpStatus.CONFLICT,
          'last_grant_confirmation_required',
          'This is the monitor\'s last view grant; confirm to revoke it');
      }
      grant.revokedAt = input.now;
      grant.revokedByUserId = input.actor.userId;
      this.audit(input.actor, 'identity.thread_grant_revoked', 'thread',
        grant.threadId,
        { userId: input.userId, reason: input.reason, lastGrant: isLast },
        input.now);
      return { grant: this.toDto(grant, input.now), lastGrantRevoked: isLast };
    });
  }

  private async guardManageable(
    actor: MemberAdminActor, userId: string,
  ): Promise<{ actorRole: OrganizationMembership['role'];
    target: OrganizationMembership }> {
    const actorMembership = await this.actorMembership(actor);
    const target = await this.target(actor, userId);
    if (!canManageMember(actorMembership.role, target.role)) {
      throw memberForbidden();
    }
    return { actorRole: actorMembership.role, target };
  }

  private async ownerCount(org: string): Promise<number> {
    const members = await this.identityStore.listOrganizationMembers(org);
    return members.filter((m) => m.role === 'owner' &&
      m.status === 'active').length;
  }

  async changeRole(
    input: Parameters<MemberAdminStore['changeRole']>[0],
  ): Promise<MemberMutationResult> {
    return this.inviteStore.runExclusive(async () => {
      const { actorRole, target } = await this.guardManageable(
        input.actor, input.userId);
      if (input.userId === input.actor.userId) {
        throw memberForbidden('You cannot change your own role');
      }
      if (actorRole === 'admin' && input.role === 'admin') {
        throw memberForbidden('Admins cannot promote members to Admin');
      }
      if (target.role === 'owner' &&
          await this.ownerCount(input.actor.organizationId) <= 1) {
        throw new InviteError(HttpStatus.CONFLICT, 'last_owner',
          'The last Owner cannot be demoted');
      }
      if (input.role === 'monitor' && target.role !== 'monitor' &&
          this.activeGrants(input.actor.organizationId, input.userId,
            input.now).length === 0) {
        throw new InviteError(HttpStatus.UNPROCESSABLE_ENTITY,
          'monitor_grant_required',
          'A monitor must hold at least one active view grant');
      }
      await this.identityStore.upsertMembership({
        ...target, role: input.role,
      });
      this.audit(input.actor, 'identity.member_role_changed', 'member',
        input.userId,
        { fromRole: target.role, toRole: input.role, reason: input.reason },
        input.now);
      return { userId: input.userId, role: input.role,
        status: target.status, revokedGrantCount: 0 };
    });
  }

  async setLocked(
    input: Parameters<MemberAdminStore['setLocked']>[0],
  ): Promise<MemberMutationResult> {
    return this.inviteStore.runExclusive(async () => {
      const { target } = await this.guardManageable(input.actor, input.userId);
      if (input.userId === input.actor.userId) {
        throw memberForbidden('You cannot lock your own account');
      }
      if (input.locked && target.role === 'owner' &&
          await this.ownerCount(input.actor.organizationId) <= 1) {
        throw new InviteError(HttpStatus.CONFLICT, 'last_owner',
          'The last Owner cannot be locked');
      }
      const status = input.locked ? 'locked' : 'active';
      let revokedGrantCount = 0;
      if (input.locked) {
        for (const grant of this.inviteStore.activatedGrants) {
          if (grant.organizationId === input.actor.organizationId &&
              grant.userId === input.userId && grant.revokedAt === null) {
            grant.revokedAt = input.now;
            grant.revokedByUserId = input.actor.userId;
            revokedGrantCount += 1;
          }
        }
      }
      await this.identityStore.upsertMembership({ ...target, status });
      this.audit(input.actor,
        input.locked ? 'identity.member_locked' : 'identity.member_unlocked',
        'member', input.userId,
        { role: target.role, reason: input.reason, revokedGrantCount },
        input.now);
      return { userId: input.userId, role: target.role, status,
        revokedGrantCount };
    });
  }

  async validateSessionRevokeTarget(
    actor: MemberAdminActor, userId: string,
  ): Promise<void> {
    return this.sessionRevoke.validateSessionRevokeTarget(actor, userId);
  }

  async beginSessionRevoke(
    input: Parameters<MemberAdminStore['beginSessionRevoke']>[0],
  ): ReturnType<MemberAdminStore['beginSessionRevoke']> {
    return this.sessionRevoke.beginSessionRevoke(input);
  }

  async recordSessionRevokeProgress(
    input: Parameters<MemberAdminStore['recordSessionRevokeProgress']>[0],
  ): ReturnType<MemberAdminStore['recordSessionRevokeProgress']> {
    return this.sessionRevoke.recordSessionRevokeProgress(input);
  }

  async failSessionRevoke(
    input: Parameters<MemberAdminStore['failSessionRevoke']>[0],
  ): Promise<void> {
    return this.sessionRevoke.failSessionRevoke(input);
  }

  async completeSessionRevoke(
    input: Parameters<MemberAdminStore['completeSessionRevoke']>[0],
  ): ReturnType<MemberAdminStore['completeSessionRevoke']> {
    return this.sessionRevoke.completeSessionRevoke(input);
  }
}
