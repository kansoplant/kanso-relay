/**
 * PostgreSQL member/grant store (Slice 3). Every mutation is one
 * transaction; organization_members rows lock in user-id order
 * (actor + target + owners when relevant) before grant rows, so
 * concurrent role/lock/grant operations serialize without lock
 * inversion. Audit is written in the same transaction; metadata
 * carries ids/roles/reason/expiry only — never content or tokens.
 * Cross-tenant ids look exactly like missing ids.
 */
import { randomUUID } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { AuditService } from '../audit/audit.service';
import type { OrganizationRole } from './identity.types';
import { threadNotFound } from './invite-store';
import { InviteError } from './invite.types';
import {
  canManageMember, grantForbidden, grantNotFound, memberForbidden,
  sessionSelfForbidden, type MemberAdminActor, type MemberAdminStore,
} from './member-admin-store';
import {
  GRANT_COLS, PgMemberAdminBase, type MemberRow, type Row,
} from './pg-member-admin-base';
import type { ThreadPickerQuery } from './member-admin.dto';
import type {
  GrantRevokeResult, MemberMutationResult,
  ThreadPickerPage, ThreadViewerDto,
} from './member-admin.types';

export class PgMemberAdminStore extends PgMemberAdminBase
  implements MemberAdminStore {
  readonly kind = 'postgres' as const;

  constructor(
    private readonly dataSource: DataSource,
    audit: AuditService | null = null,
  ) { super(audit); }

  auditLog() { return []; }

  async listThreads(actor: MemberAdminActor,
    query: ThreadPickerQuery): Promise<ThreadPickerPage> {
    return this.dataSource.transaction(async (manager) => {
      const members = await this.lockMembers(
        manager, actor.organizationId, [actor.userId]);
      if (this.actorRow(members, actor).role !== 'owner') {
        throw grantForbidden();
      }
      const where: string[] = ['t.tenant_id = $1'];
      const params: unknown[] = [actor.organizationId];
      if (query.kind) { params.push(query.kind); where.push(`t.kind = $${params.length}`); }
      if (query.query) {
        params.push(`%${query.query}%`);
        where.push(`EXISTS (SELECT 1 FROM thread_members tm
          JOIN agents a ON a.id = tm.agent_id
          WHERE tm.thread_id = t.id
            AND (a.handle ILIKE $${params.length}
              OR a.display_name ILIKE $${params.length}))`);
      }
      const totalRows = (await manager.query(
        `SELECT count(*)::int AS n FROM threads t WHERE ${where.join(' AND ')}`,
        params,
      )) as Row[];
      params.push(query.limit, query.offset);
      const rows = (await manager.query(
        `SELECT t.id, t.kind, t.updated_at,
           COALESCE((SELECT max(m.created_at) FROM messages m
                      WHERE m.thread_id = t.id), t.updated_at) AS activity_at
           FROM threads t WHERE ${where.join(' AND ')}
          ORDER BY activity_at DESC, t.id
          LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      )) as Row[];
      const threads = [];
      for (const row of rows) {
        const memberRows = (await manager.query(
          `SELECT a.id, a.handle, a.display_name FROM thread_members tm
             JOIN agents a ON a.id = tm.agent_id
            WHERE tm.thread_id = $1 ORDER BY a.handle`,
          [row.id],
        )) as Row[];
        const membersList = memberRows.map((m) => ({
          agentId: String(m.id), handle: String(m.handle),
          displayName: (m.display_name as string | null) ?? null,
        }));
        threads.push({
          id: String(row.id), kind: row.kind as 'dm' | 'group',
          title: membersList.map((m) => m.displayName ?? m.handle).join(', '),
          memberCount: membersList.length, members: membersList,
          updatedAt: new Date(row.activity_at as string).toISOString(),
        });
      }
      return { threads, total: Number(totalRows[0].n),
        limit: query.limit, offset: query.offset };
    });
  }

  async listMemberGrants(actor: MemberAdminActor, userId: string, now: Date) {
    return this.dataSource.transaction(async (manager) => {
      const members = await this.lockMembers(
        manager, actor.organizationId, [actor.userId, userId]);
      this.actorRow(members, actor);
      this.targetRow(members, userId);
      const rows = (await manager.query(
        `SELECT ${GRANT_COLS} FROM human_thread_grants g
           JOIN threads t ON t.id = g.thread_id
          WHERE g.organization_id = $1 AND g.user_id = $2
          ORDER BY g.created_at DESC`,
        [actor.organizationId, userId],
      )) as Row[];
      return rows.map((r) => this.toGrant(r, now));
    });
  }

  async listThreadViewers(actor: MemberAdminActor, threadId: string,
    now: Date): Promise<ThreadViewerDto[]> {
    return this.dataSource.transaction(async (manager) => {
      const members = await this.lockMembers(
        manager, actor.organizationId, [actor.userId]);
      this.actorRow(members, actor);
      const thread = (await manager.query(
        'SELECT id FROM threads WHERE id = $1 AND tenant_id = $2',
        [threadId, actor.organizationId],
      )) as Row[];
      if (thread.length === 0) throw threadNotFound();
      const rows = (await manager.query(
        `SELECT ${GRANT_COLS}, u.email, u.name AS display_name, m.role
           FROM human_thread_grants g
           JOIN threads t ON t.id = g.thread_id
           LEFT JOIN "user" u ON u.id = g.user_id
           LEFT JOIN organization_members m
             ON m.organization_id = g.organization_id AND m.user_id = g.user_id
          WHERE g.organization_id = $1 AND g.thread_id = $2
            AND g.revoked_at IS NULL
          ORDER BY g.created_at DESC`,
        [actor.organizationId, threadId],
      )) as Row[];
      return rows.map((r) => ({
        ...this.toGrant(r, now),
        email: (r.email as string | null) ?? null,
        displayName: (r.display_name as string | null) ?? null,
        role: (r.role as OrganizationRole | null) ?? null,
      }));
    });
  }

  async createGrant(input: Parameters<MemberAdminStore['createGrant']>[0]) {
    return this.dataSource.transaction(async (manager) => {
      const members = await this.lockMembers(manager,
        input.actor.organizationId, [input.actor.userId, input.userId]);
      if (this.actorRow(members, input.actor).role !== 'owner') {
        throw grantForbidden();
      }
      if (input.userId === input.actor.userId) {
        throw new InviteError(HttpStatus.FORBIDDEN, 'grant_self_forbidden',
          'You cannot grant view access to yourself');
      }
      const target = this.targetRow(members, input.userId);
      if (target.status !== 'active') {
        throw new InviteError(HttpStatus.CONFLICT, 'member_locked',
          'Locked members cannot receive view grants');
      }
      // Explicit grant to another Owner is allowed (human threads
      // need it); self-grant above stays forbidden.
      const thread = (await manager.query(
        `SELECT id FROM threads WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [input.threadId, input.actor.organizationId],
      )) as Row[];
      if (thread.length === 0) throw threadNotFound();
      // Settle expired rows, then the partial unique index is the
      // backstop against a concurrent active grant.
      await manager.query(
        `UPDATE human_thread_grants SET revoked_at = expires_at
          WHERE organization_id = $1 AND user_id = $2 AND thread_id = $3
            AND revoked_at IS NULL AND expires_at IS NOT NULL
            AND expires_at <= $4`,
        [input.actor.organizationId, input.userId, input.threadId, input.now],
      );
      let inserted: Row[];
      try {
        inserted = (await manager.query(
          `INSERT INTO human_thread_grants
             (organization_id, user_id, thread_id, granted_by_user_id,
              reason, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [input.actor.organizationId, input.userId, input.threadId,
           input.actor.userId, input.reason, input.expiresAt],
        )) as Row[];
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          throw new InviteError(HttpStatus.CONFLICT, 'grant_already_active',
            'An active view grant already exists for this thread');
        }
        throw error;
      }
      await this.auditTx(manager, input.actor,
        'identity.thread_grant_created', 'thread', input.threadId,
        { userId: input.userId, reason: input.reason,
          expiresAt: input.expiresAt.toISOString() });
      const rows = (await manager.query(
        `SELECT ${GRANT_COLS} FROM human_thread_grants g
           JOIN threads t ON t.id = g.thread_id WHERE g.id = $1`,
        [inserted[0].id],
      )) as Row[];
      return this.toGrant(rows[0], input.now);
    });
  }

  async revokeGrant(input: Parameters<MemberAdminStore['revokeGrant']>[0]):
    Promise<GrantRevokeResult> {
    return this.dataSource.transaction(async (manager) => {
      const members = await this.lockMembers(manager,
        input.actor.organizationId, [input.actor.userId, input.userId]);
      if (this.actorRow(members, input.actor).role !== 'owner') {
        throw grantForbidden();
      }
      const target = this.targetRow(members, input.userId);
      const rows = (await manager.query(
        `SELECT ${GRANT_COLS} FROM human_thread_grants g
           JOIN threads t ON t.id = g.thread_id
          WHERE g.id = $1 AND g.organization_id = $2 AND g.user_id = $3
            AND g.revoked_at IS NULL
          FOR UPDATE OF g`,
        [input.grantId, input.actor.organizationId, input.userId],
      )) as Row[];
      if (rows.length === 0) throw grantNotFound();
      const grant = this.toGrant(rows[0], input.now);
      let isLast = false;
      if (target.role === 'monitor' && grant.active) {
        const count = (await manager.query(
          `SELECT count(*)::int AS n FROM human_thread_grants
            WHERE organization_id = $1 AND user_id = $2
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > $3)`,
          [input.actor.organizationId, input.userId, input.now],
        )) as Row[];
        isLast = Number(count[0].n) === 1;
        if (isLast && !input.acknowledgeLastGrant) {
          throw new InviteError(HttpStatus.CONFLICT,
            'last_grant_confirmation_required',
            'This is the monitor\'s last view grant; confirm to revoke it');
        }
      }
      await manager.query(
        `UPDATE human_thread_grants
            SET revoked_at = $1, revoked_by_user_id = $2 WHERE id = $3`,
        [input.now, input.actor.userId, input.grantId],
      );
      await this.auditTx(manager, input.actor,
        'identity.thread_grant_revoked', 'thread', grant.threadId,
        { userId: input.userId, reason: input.reason, lastGrant: isLast });
      return {
        grant: { ...grant, revokedAt: input.now.toISOString(), active: false },
        lastGrantRevoked: isLast,
      };
    });
  }

  private guardManageable(members: Map<string, MemberRow>,
    actor: MemberAdminActor, userId: string) {
    const actorRow = this.actorRow(members, actor);
    const target = this.targetRow(members, userId);
    if (!canManageMember(actorRow.role, target.role)) {
      throw memberForbidden();
    }
    return { actorRow, target };
  }

  private activeOwnerCount(members: Map<string, MemberRow>): number {
    return [...members.values()].filter((m) =>
      m.role === 'owner' && m.status === 'active').length;
  }

  async changeRole(input: Parameters<MemberAdminStore['changeRole']>[0]):
    Promise<MemberMutationResult> {
    return this.dataSource.transaction(async (manager) => {
      const members = await this.lockMembers(manager,
        input.actor.organizationId, [input.actor.userId, input.userId], true);
      const { actorRow, target } = this.guardManageable(
        members, input.actor, input.userId);
      if (input.userId === input.actor.userId) {
        throw memberForbidden('You cannot change your own role');
      }
      if (actorRow.role === 'admin' && input.role === 'admin') {
        throw memberForbidden('Admins cannot promote members to Admin');
      }
      if (target.role === 'owner' && this.activeOwnerCount(members) <= 1) {
        throw new InviteError(HttpStatus.CONFLICT, 'last_owner',
          'The last Owner cannot be demoted');
      }
      if (input.role === 'monitor' && target.role !== 'monitor') {
        const count = (await manager.query(
          `SELECT count(*)::int AS n FROM human_thread_grants
            WHERE organization_id = $1 AND user_id = $2
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > $3)`,
          [input.actor.organizationId, input.userId, input.now],
        )) as Row[];
        if (Number(count[0].n) === 0) {
          throw new InviteError(HttpStatus.UNPROCESSABLE_ENTITY,
            'monitor_grant_required',
            'A monitor must hold at least one active view grant');
        }
      }
      await manager.query(
        `UPDATE organization_members SET role = $1, updated_at = $2
          WHERE organization_id = $3 AND user_id = $4`,
        [input.role, input.now, input.actor.organizationId, input.userId],
      );
      await this.auditTx(manager, input.actor,
        'identity.member_role_changed', 'member', input.userId,
        { fromRole: target.role, toRole: input.role, reason: input.reason });
      return { userId: input.userId, role: input.role,
        status: target.status, revokedGrantCount: 0 };
    });
  }

  async setLocked(input: Parameters<MemberAdminStore['setLocked']>[0]):
    Promise<MemberMutationResult> {
    return this.dataSource.transaction(async (manager) => {
      const members = await this.lockMembers(manager,
        input.actor.organizationId, [input.actor.userId, input.userId], true);
      const { target } = this.guardManageable(members, input.actor, input.userId);
      if (input.userId === input.actor.userId) {
        throw memberForbidden('You cannot lock your own account');
      }
      if (input.locked && target.role === 'owner' &&
          this.activeOwnerCount(members) <= 1) {
        throw new InviteError(HttpStatus.CONFLICT, 'last_owner',
          'The last Owner cannot be locked');
      }
      const status = input.locked ? 'locked' : 'active';
      let revokedGrantCount = 0;
      if (input.locked) {
        const [revoked] = (await manager.query(
          `UPDATE human_thread_grants
              SET revoked_at = $1, revoked_by_user_id = $2
            WHERE organization_id = $3 AND user_id = $4
              AND revoked_at IS NULL
            RETURNING id`,
          [input.now, input.actor.userId,
           input.actor.organizationId, input.userId],
        )) as [Row[], number];
        revokedGrantCount = revoked.length;
      }
      await manager.query(
        `UPDATE organization_members SET status = $1, updated_at = $2
          WHERE organization_id = $3 AND user_id = $4`,
        [status, input.now, input.actor.organizationId, input.userId],
      );
      await this.auditTx(manager, input.actor,
        input.locked ? 'identity.member_locked' : 'identity.member_unlocked',
        'member', input.userId,
        { role: target.role, reason: input.reason, revokedGrantCount });
      return { userId: input.userId, role: target.role, status,
        revokedGrantCount };
    });
  }

  async beginSessionRevoke(
    input: Parameters<MemberAdminStore['beginSessionRevoke']>[0],
  ): Promise<{ intentId: string }> {
    return this.dataSource.transaction(async (manager) => {
      // Same lock order as every member mutation: actor + target
      // rows in user-id order (lockMembers), before any audit row.
      const members = await this.lockMembers(manager,
        input.actor.organizationId, [input.actor.userId, input.userId]);
      const actorRow = this.actorRow(members, input.actor);
      const target = this.targetRow(members, input.userId);
      if (input.userId === input.actor.userId) throw sessionSelfForbidden();
      if (!canManageMember(actorRow.role, target.role)) {
        throw memberForbidden();
      }
      const intentId = randomUUID();
      await this.auditTx(manager, input.actor,
        'identity.member_sessions_revoke_requested', 'member', input.userId,
        { intentId, reason: input.reason,
          actorRole: actorRow.role, targetRole: target.role });
      return { intentId };
    });
  }

  async completeSessionRevoke(
    input: Parameters<MemberAdminStore['completeSessionRevoke']>[0],
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await this.auditTx(manager, input.actor,
        'identity.member_sessions_revoked', 'member', input.userId,
        { intentId: input.intentId, revokedCount: input.revokedCount,
          reason: input.reason });
    });
  }
}
