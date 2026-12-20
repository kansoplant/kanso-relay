/**
 * Durable session-revoke operation for the memory member-admin
 * store (tests only). Mirrors the PostgreSQL operation table:
 * intent audited before any provider effect, an open operation is
 * resumed on retry, completion is idempotent. All work runs on
 * the invite-store mutex (via deps), so authority re-reads cannot
 * race role/lock/grant mutations.
 */
import { randomUUID } from 'node:crypto';
import type { OrganizationMembership } from './identity.types';
import {
  canManageMember, hashSessionIds, memberForbidden, memberNotFound,
  sessionRevokeTotal, sessionSelfForbidden,
  type MemberAdminActor, type MemberAdminStore,
} from './member-admin-store';

export interface MemorySessionRevokeDeps {
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
  actorMembership(
    actor: MemberAdminActor,
  ): Promise<OrganizationMembership>;
  target(
    actor: MemberAdminActor, userId: string,
  ): Promise<OrganizationMembership>;
  audit(actor: MemberAdminActor, action: string, targetType: string,
    targetId: string, metadata: Record<string, unknown> | null,
    now: Date): void;
}

/** Durable session-revoke operation (mirrors the PG table). */
interface SessionRevokeOp {
  intentId: string;
  organizationId: string;
  actorUserId: string;
  targetUserId: string;
  status: 'pending' | 'failed' | 'completed';
  reason: string | null;
  revokedCount: number;
  sessionIdHashes: string[];
  attempts: number;
  lastError: string | null;
}

export class MemorySessionRevokeOperation {
  private sessionRevokeOps: SessionRevokeOp[] = [];

  constructor(private readonly deps: MemorySessionRevokeDeps) {}

  private sessionRevokeOp(
    actor: MemberAdminActor, userId: string, intentId: string,
  ): SessionRevokeOp {
    // Not actor-scoped: any authorized manager reconciles.
    const op = this.sessionRevokeOps.find((o) =>
      o.intentId === intentId &&
      o.organizationId === actor.organizationId &&
      o.targetUserId === userId);
    if (!op) throw memberNotFound();
    return op;
  }

  private async assertTarget(
    actor: MemberAdminActor, userId: string,
  ): Promise<{ actorRole: string; targetRole: string }> {
    const actorRow = await this.deps.actorMembership(actor);
    const target = await this.deps.target(actor, userId);
    if (userId === actor.userId) throw sessionSelfForbidden();
    if (!canManageMember(actorRow.role, target.role)) {
      throw memberForbidden();
    }
    return { actorRole: actorRow.role, targetRole: target.role };
  }

  async validateSessionRevokeTarget(
    actor: MemberAdminActor, userId: string,
  ): Promise<void> {
    await this.deps.runExclusive(() => this.assertTarget(actor, userId));
  }

  async beginSessionRevoke(
    input: Parameters<MemberAdminStore['beginSessionRevoke']>[0],
  ): ReturnType<MemberAdminStore['beginSessionRevoke']> {
    // Mutex mirrors the PG row locks: authority is re-read and the
    // operation + intent audited atomically w.r.t. role/lock/grant
    // mutations, and a retry cannot race a second open operation
    // for the same org + target into existence.
    return this.deps.runExclusive(async () => {
      // Revalidate inside the snapshot mutex: the pre-provider
      // check does not authorize the effect on its own.
      const { actorRole, targetRole } =
        await this.assertTarget(input.actor, input.userId);
      const hashes = hashSessionIds(input.sessionIds);
      const open = this.sessionRevokeOps.find((o) =>
        o.organizationId === input.actor.organizationId &&
        o.targetUserId === input.userId && o.status !== 'completed');
      if (open) {
        open.status = 'pending';
        open.attempts += 1;
        open.sessionIdHashes = [...new Set(
          [...open.sessionIdHashes, ...hashes])];
        if (open.actorUserId !== input.actor.userId) {
          this.deps.audit(input.actor,
            'identity.member_sessions_revoke_resumed', 'member',
            input.userId,
            { intentId: open.intentId,
              originatorUserId: open.actorUserId }, input.now);
        }
        return { intentId: open.intentId,
          revokedCount: open.revokedCount, resumed: true };
      }
      const intentId = randomUUID();
      this.sessionRevokeOps.push({
        intentId, organizationId: input.actor.organizationId,
        actorUserId: input.actor.userId, targetUserId: input.userId,
        status: 'pending', reason: input.reason, revokedCount: 0,
        sessionIdHashes: hashes, attempts: 1, lastError: null,
      });
      this.deps.audit(input.actor, 'identity.member_sessions_revoke_requested',
        'member', input.userId,
        { intentId, reason: input.reason, sessionCount: hashes.length,
          actorRole, targetRole }, input.now);
      return { intentId, revokedCount: 0, resumed: false };
    });
  }

  async recordSessionRevokeProgress(
    input: Parameters<MemberAdminStore['recordSessionRevokeProgress']>[0],
  ): ReturnType<MemberAdminStore['recordSessionRevokeProgress']> {
    return this.deps.runExclusive(async () => {
      const op = this.sessionRevokeOp(input.actor, input.userId,
        input.intentId);
      if (op.status !== 'completed') op.revokedCount += input.revokedCount;
      return { revokedCount: op.revokedCount };
    });
  }

  async failSessionRevoke(
    input: Parameters<MemberAdminStore['failSessionRevoke']>[0],
  ): Promise<void> {
    return this.deps.runExclusive(async () => {
      const op = this.sessionRevokeOp(input.actor, input.userId,
        input.intentId);
      if (op.status === 'completed') return;
      op.status = 'failed';
      op.revokedCount += input.revokedCount;
      op.lastError = input.error.slice(0, 500);
      this.deps.audit(input.actor, 'identity.member_sessions_revoke_failed',
        'member', input.userId,
        { intentId: op.intentId, revokedCount: op.revokedCount,
          attempts: op.attempts }, input.now);
    });
  }

  async completeSessionRevoke(
    input: Parameters<MemberAdminStore['completeSessionRevoke']>[0],
  ): ReturnType<MemberAdminStore['completeSessionRevoke']> {
    return this.deps.runExclusive(async () => {
      const op = this.sessionRevokeOp(input.actor, input.userId,
        input.intentId);
      // Idempotent: a retry after a lost completion response (or a
      // second concurrent reconciler) records nothing twice.
      if (op.status === 'completed') {
        return { revokedCount: op.revokedCount };
      }
      op.revokedCount = sessionRevokeTotal(op.revokedCount,
        op.sessionIdHashes, input.remainingSessionIds);
      op.status = 'completed';
      op.lastError = null;
      this.deps.audit(input.actor, 'identity.member_sessions_revoked', 'member',
        input.userId,
        { intentId: op.intentId, revokedCount: op.revokedCount,
          reason: input.reason ?? op.reason }, input.now);
      return { revokedCount: op.revokedCount };
    });
  }
}
