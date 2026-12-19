/**
 * Shared row-locking / DTO helpers for the PostgreSQL member-admin
 * store (Slice 3). Members lock in user-id order before grant rows;
 * audit metadata carries ids/roles/reason/expiry only.
 */
import type { EntityManager } from 'typeorm';
import type { AuditService } from '../audit/audit.service';
import type { OrganizationRole } from './identity.types';
import {
  memberForbidden, memberNotFound, type MemberAdminActor,
} from './member-admin-store';
import type { HumanGrantDto } from './member-admin.types';

export type Row = Record<string, unknown>;
export interface MemberRow {
  userId: string;
  role: OrganizationRole;
  status: 'active' | 'locked';
}

export const GRANT_COLS = `g.id, g.user_id, g.thread_id, g.granted_by_user_id,
  g.reason, g.expires_at, g.revoked_at, g.created_at,
  t.kind AS thread_kind,
  (SELECT string_agg(COALESCE(a.display_name, a.handle), ', '
     ORDER BY a.handle)
     FROM thread_members tm JOIN agents a ON a.id = tm.agent_id
    WHERE tm.thread_id = g.thread_id) AS thread_title`;


export abstract class PgMemberAdminBase {
  protected constructor(
    protected readonly audit: AuditService | null,
  ) {}

  protected async auditTx(manager: EntityManager, actor: MemberAdminActor,
    action: string, targetType: string, targetId: string,
    metadata: Record<string, unknown> | null): Promise<void> {
    const record = {
      tenantId: actor.organizationId, actor: `human:${actor.userId}`,
      action, targetType, targetId, metadata,
    };
    if (this.audit) { await this.audit.record(record, manager); return; }
    await manager.query(
      `INSERT INTO audit_logs (tenant_id, actor, action, target_type, target_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [record.tenantId, record.actor, action, targetType, targetId,
       JSON.stringify(metadata)],
    );
  }

  /** Lock member rows in user-id order; returns them by userId. */
  protected async lockMembers(manager: EntityManager, org: string,
    userIds: string[], includeOwners = false): Promise<Map<string, MemberRow>> {
    const rows = (await manager.query(
      `SELECT user_id, role, status FROM organization_members
        WHERE organization_id = $1
          AND (user_id = ANY($2::text[]) OR ($3 AND role = 'owner'))
        ORDER BY user_id
        FOR UPDATE`,
      [org, userIds, includeOwners],
    )) as Row[];
    return new Map(rows.map((r) => [String(r.user_id), {
      userId: String(r.user_id),
      role: r.role as OrganizationRole,
      status: r.status as MemberRow['status'],
    }]));
  }

  protected actorRow(members: Map<string, MemberRow>,
    actor: MemberAdminActor): MemberRow {
    const row = members.get(actor.userId);
    if (!row || row.status !== 'active' ||
        (row.role !== 'owner' && row.role !== 'admin')) {
      throw memberForbidden();
    }
    return row;
  }

  protected targetRow(members: Map<string, MemberRow>, userId: string): MemberRow {
    const row = members.get(userId);
    if (!row) throw memberNotFound();
    return row;
  }

  protected toGrant(row: Row, now: Date): HumanGrantDto {
    const expiresAt = row.expires_at ? new Date(row.expires_at as string) : null;
    const revokedAt = row.revoked_at ? new Date(row.revoked_at as string) : null;
    return {
      id: String(row.id), userId: String(row.user_id),
      threadId: String(row.thread_id),
      threadTitle: (row.thread_title as string | null) ?? null,
      threadKind: (row.thread_kind as 'dm' | 'group' | null) ?? null,
      grantedByUserId: (row.granted_by_user_id as string | null) ?? null,
      reason: (row.reason as string | null) ?? null,
      expiresAt: expiresAt?.toISOString() ?? null,
      revokedAt: revokedAt?.toISOString() ?? null,
      createdAt: new Date(row.created_at as string).toISOString(),
      active: revokedAt === null &&
        (expiresAt === null || expiresAt.getTime() > now.getTime()),
    };
  }

}
