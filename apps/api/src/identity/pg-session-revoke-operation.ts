/**
 * Durable session-revoke operation for the PostgreSQL member-admin
 * store. The provider effect cannot join the store transaction, so
 * begin locks actor + target member rows (user-id order, as every
 * other mutation), revalidates authority, and writes the pending
 * operation + intent audit in one transaction; progress/fail/
 * complete then lock only the operation row. An open operation is
 * resumed on retry and completion is idempotent — see
 * MemberAdminStore for the full contract.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import type { AuditService } from '../audit/audit.service';
import {
  canManageMember, memberForbidden, memberNotFound,
  sessionSelfForbidden,
  type MemberAdminActor, type MemberAdminStore,
} from './member-admin-store';
import { PgMemberAdminBase, type Row } from './pg-member-admin-base';

export class PgSessionRevokeOperation extends PgMemberAdminBase {
  constructor(
    private readonly dataSource: DataSource,
    audit: AuditService | null = null,
  ) { super(audit); }

  /**
   * Lock the operation row for this org + actor + target + intent.
   * Callers that also lock member rows (begin) take member locks
   * first, matching every other mutation's order; progress/fail/
   * complete lock only the operation row, so no inversion.
   */
  private async lockSessionRevokeOp(
    manager: EntityManager,
    actor: MemberAdminActor, userId: string, intentId: string,
  ): Promise<{ status: string; revokedCount: number; attempts: number;
    reason: string | null }> {
    const rows = (await manager.query(
      `SELECT status, revoked_count, attempts, reason
         FROM identity_session_revoke_operations
        WHERE id = $1 AND organization_id = $2
          AND actor_user_id = $3 AND target_user_id = $4
        FOR UPDATE`,
      [intentId, actor.organizationId, actor.userId, userId],
    )) as Row[];
    if (rows.length === 0) throw memberNotFound();
    return {
      status: String(rows[0].status),
      revokedCount: Number(rows[0].revoked_count),
      attempts: Number(rows[0].attempts),
      reason: (rows[0].reason as string | null) ?? null,
    };
  }

  async beginSessionRevoke(
    input: Parameters<MemberAdminStore['beginSessionRevoke']>[0],
  ): ReturnType<MemberAdminStore['beginSessionRevoke']> {
    return this.dataSource.transaction(async (manager) => {
      // Same lock order as every member mutation: actor + target
      // rows in user-id order (lockMembers), before the operation
      // row and any audit row. The member locks serialize begins
      // for the same triple, so reuse-or-create cannot race; the
      // partial unique index on open operations is the backstop.
      const members = await this.lockMembers(manager,
        input.actor.organizationId, [input.actor.userId, input.userId]);
      const actorRow = this.actorRow(members, input.actor);
      const target = this.targetRow(members, input.userId);
      if (input.userId === input.actor.userId) throw sessionSelfForbidden();
      if (!canManageMember(actorRow.role, target.role)) {
        throw memberForbidden();
      }
      const open = (await manager.query(
        `SELECT id, revoked_count FROM identity_session_revoke_operations
          WHERE organization_id = $1 AND actor_user_id = $2
            AND target_user_id = $3 AND status IN ('pending', 'failed')
          FOR UPDATE`,
        [input.actor.organizationId, input.actor.userId, input.userId],
      )) as Row[];
      if (open.length > 0) {
        // Retry reconcile: resume the stranded operation — same
        // intent id, no second intent audit, recorded count kept.
        await manager.query(
          `UPDATE identity_session_revoke_operations
              SET status = 'pending', attempts = attempts + 1,
                  updated_at = $2
            WHERE id = $1`,
          [open[0].id, input.now],
        );
        return { intentId: String(open[0].id),
          revokedCount: Number(open[0].revoked_count), resumed: true };
      }
      const intentId = randomUUID();
      await manager.query(
        `INSERT INTO identity_session_revoke_operations
           (id, organization_id, actor_user_id, target_user_id, status,
            reason, revoked_count, attempts, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'pending', $5, 0, 1, $6, $6)`,
        [intentId, input.actor.organizationId, input.actor.userId,
         input.userId, input.reason, input.now],
      );
      await this.auditTx(manager, input.actor,
        'identity.member_sessions_revoke_requested', 'member', input.userId,
        { intentId, reason: input.reason,
          actorRole: actorRow.role, targetRole: target.role });
      return { intentId, revokedCount: 0, resumed: false };
    });
  }

  async recordSessionRevokeProgress(
    input: Parameters<MemberAdminStore['recordSessionRevokeProgress']>[0],
  ): ReturnType<MemberAdminStore['recordSessionRevokeProgress']> {
    return this.dataSource.transaction(async (manager) => {
      const op = await this.lockSessionRevokeOp(manager, input.actor,
        input.userId, input.intentId);
      if (op.status === 'completed') {
        return { revokedCount: op.revokedCount };
      }
      const revokedCount = op.revokedCount + input.revokedCount;
      await manager.query(
        `UPDATE identity_session_revoke_operations
            SET revoked_count = $2, updated_at = $3 WHERE id = $1`,
        [input.intentId, revokedCount, input.now],
      );
      return { revokedCount };
    });
  }

  async failSessionRevoke(
    input: Parameters<MemberAdminStore['failSessionRevoke']>[0],
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const op = await this.lockSessionRevokeOp(manager, input.actor,
        input.userId, input.intentId);
      if (op.status === 'completed') return;
      const revokedCount = op.revokedCount + input.revokedCount;
      await manager.query(
        `UPDATE identity_session_revoke_operations
            SET status = 'failed', revoked_count = $2,
                last_error = $3, updated_at = $4
          WHERE id = $1`,
        [input.intentId, revokedCount, input.error.slice(0, 500),
         input.now],
      );
      await this.auditTx(manager, input.actor,
        'identity.member_sessions_revoke_failed', 'member', input.userId,
        { intentId: input.intentId, revokedCount,
          attempts: op.attempts });
    });
  }

  async completeSessionRevoke(
    input: Parameters<MemberAdminStore['completeSessionRevoke']>[0],
  ): ReturnType<MemberAdminStore['completeSessionRevoke']> {
    return this.dataSource.transaction(async (manager) => {
      const op = await this.lockSessionRevokeOp(manager, input.actor,
        input.userId, input.intentId);
      // Idempotent: a retry after a lost completion response (or a
      // second concurrent reconciler) writes no second completion
      // audit and returns the recorded total. If the audit insert
      // below fails, the whole transaction rolls back and the
      // operation stays open with its recorded count for the retry.
      if (op.status === 'completed') {
        return { revokedCount: op.revokedCount };
      }
      const revokedCount = op.revokedCount + input.revokedCount;
      await manager.query(
        `UPDATE identity_session_revoke_operations
            SET status = 'completed', revoked_count = $2,
                last_error = NULL, completed_at = $3, updated_at = $3
          WHERE id = $1`,
        [input.intentId, revokedCount, input.now],
      );
      await this.auditTx(manager, input.actor,
        'identity.member_sessions_revoked', 'member', input.userId,
        { intentId: input.intentId, revokedCount,
          reason: input.reason ?? op.reason });
      return { revokedCount };
    });
  }
}
