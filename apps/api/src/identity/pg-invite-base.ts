/**
 * PostgreSQL invite store base (Slice 2): row mapping, audit,
 * lazy expiry, mail helpers, accept finalization. The store
 * class in pg-invite-store.ts holds the public operations. Every mutation is one
 * transaction: invite + token hash + grants + mail outbox +
 * audit commit or roll back together. Invite rows lock FOR
 * UPDATE so concurrent accept/resend/revoke serialize on the row
 * and exactly one transition wins; the partial unique indexes
 * (pending per org+email, active outbox per invite, active grant
 * per org+user+thread) are the DB backstops. Cross-tenant ids
 * look exactly like missing ids (404, no existence leak).
 */
import type { DataSource, EntityManager } from 'typeorm';
import type { AuditService } from '../audit/audit.service';
import {
  alreadyMember, alreadyPending, inviteAudit, threadNotFound,
  type AcceptOutcome, type CreateInviteInput, type InviteWithMeta,
} from './invite-store';
import {
  type InviteAuditRecord,
  type InviteRecord,
  type InviteStatus,
  type MailOutboxRecord,
} from './invite.types';

export type Row = Record<string, unknown>;

export function toInvite(row: Row): InviteRecord {
  return {
    id: String(row.id),
    organizationId: String(row.organization_id),
    email: String(row.email),
    role: row.role as InviteRecord['role'],
    tokenHash: String(row.token_hash),
    invitedByUserId: (row.invited_by_user_id as string | null) ?? null,
    status: row.status as InviteStatus,
    expiresAt: new Date(row.expires_at as string),
    acceptedAt: row.accepted_at ? new Date(row.accepted_at as string) : null,
    acceptedUserId: (row.accepted_user_id as string | null) ?? null,
    createdAt: new Date(row.created_at as string),
    updatedAt: new Date(row.updated_at as string),
  };
}

export function toMail(row: Row): MailOutboxRecord {
  return {
    id: String(row.id),
    organizationId: (row.organization_id as string | null) ?? null,
    inviteId: (row.invite_id as string | null) ?? null,
    kind: row.kind === 'password-reset' ? 'password-reset' : 'invite',
    recipientEmail: String(row.recipient_email),
    payloadCiphertext: (row.payload_ciphertext as string | null) ?? null,
    status: row.status as MailOutboxRecord['status'],
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    nextAttemptAt: new Date(row.next_attempt_at as string),
    lastErrorCode: (row.last_error_code as string | null) ?? null,
    createdAt: new Date(row.created_at as string),
    updatedAt: new Date(row.updated_at as string),
    sentAt: row.sent_at ? new Date(row.sent_at as string) : null,
  };
}

export const INVITE_COLS = `id, organization_id, email, role, token_hash,
  invited_by_user_id, status, expires_at, accepted_at,
  accepted_user_id, created_at, updated_at`;

export abstract class PgInviteStoreBase {
  constructor(
    protected readonly dataSource: DataSource,
    private readonly audit: AuditService | null = null,
  ) {}

  protected async auditTx(manager: EntityManager, record: InviteAuditRecord): Promise<void> {
    if (this.audit) {
      await this.audit.record(
        {
          tenantId: record.tenantId, actor: record.actor,
          action: record.action, targetType: record.targetType,
          targetId: record.targetId, metadata: record.metadata,
        },
        manager,
      );
      return;
    }
    await manager.query(
      `INSERT INTO audit_logs (tenant_id, actor, action, target_type, target_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [record.tenantId, record.actor, record.action, record.targetType,
       record.targetId, JSON.stringify(record.metadata)],
    );
  }

  protected async meta(manager: EntityManager, invite: InviteRecord): Promise<InviteWithMeta> {
    const grants = (await manager.query(
      `SELECT thread_id, expires_at FROM human_invite_grants
        WHERE invite_id = $1 ORDER BY created_at`,
      [invite.id],
    )) as Row[];
    const mail = (await manager.query(
      `SELECT status, attempts FROM identity_mail_outbox
        WHERE invite_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [invite.id],
    )) as Row[];
    return {
      invite,
      grantThreadIds: grants.map((g) => String(g.thread_id)),
      grantExpiresAt: grants[0]?.expires_at
        ? new Date(grants[0].expires_at as string) : null,
      mailStatus: (mail[0]?.status as InviteWithMeta['mailStatus']) ?? null,
      mailAttempts: mail[0] ? Number(mail[0].attempts) : 0,
    };
  }

  /**
   * Expire stale pending invites of one org (or one invite in
   * that org). organizationId is mandatory: a foreign-tenant
   * invite id must never be mutated by another tenant's read.
   *
   * Locking: the org-wide sweep runs after a per-invite lock in
   * the expired-resend path (lockInvite -> createInviteTx), so
   * a plain org-wide UPDATE can deadlock (40P01) against a
   * concurrent resend/revoke/accept holding another invite row
   * while its own sweep wants rows this transaction locked.
   * The sweep therefore locks candidates in id order with
   * SKIP LOCKED: a row locked by another transaction is mid-
   * transition (renewed/accepted/revoked/expired there), so
   * skipping it is safe — if that transaction rolls back, the
   * next sweep expires it. The single-invite scope keeps the
   * blocking update: callers already hold that row lock or
   * must observe the settled state, and one row cannot cycle.
   */
  protected async expireStale(
    manager: EntityManager, now: Date,
    scope: { organizationId: string; inviteId?: string },
  ): Promise<void> {
    // TypeORM UPDATE/DELETE ... RETURNING yields [rows, count],
    // unlike INSERT/SELECT which yield rows (see queue-ack.ts).
    let rows: Row[];
    if (scope.inviteId) {
      [rows] = (await manager.query(
        `UPDATE human_invites SET status = 'expired', updated_at = $1
          WHERE status = 'pending' AND expires_at <= $1
            AND organization_id = $2 AND id = $3
          RETURNING ${INVITE_COLS}`,
        [now, scope.organizationId, scope.inviteId],
      )) as [Row[], number];
    } else {
      const locked = (await manager.query(
        `SELECT id FROM human_invites
          WHERE status = 'pending' AND expires_at <= $1
            AND organization_id = $2
          ORDER BY id
          FOR UPDATE SKIP LOCKED`,
        [now, scope.organizationId],
      )) as Row[];
      if (locked.length === 0) return;
      [rows] = (await manager.query(
        `UPDATE human_invites SET status = 'expired', updated_at = $1
          WHERE id = ANY($2::uuid[])
          RETURNING ${INVITE_COLS}`,
        [now, locked.map((r) => String(r.id))],
      )) as [Row[], number];
    }
    rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    for (const row of rows) {
      const invite = toInvite(row);
      await manager.query(
        'DELETE FROM human_invite_grants WHERE invite_id = $1', [invite.id]);
      await manager.query(
        'DELETE FROM identity_invite_bindings WHERE invite_id = $1', [invite.id]);
    }
    // One batch cancel for the whole sweep: cancelMail locks
    // outbox rows in outbox-id order, not invite-id order (the
    // two orders disagree for random UUIDs, which inverted
    // against claimDueMail and deadlocked — see cancelMail).
    await this.cancelMail(manager, rows.map((r) => String(r.id)));
    for (const row of rows) {
      const invite = toInvite(row);
      await this.auditTx(manager, inviteAudit(invite, 'system',
        'identity.invite_expired', { role: invite.role }, now));
    }
  }

  /** Map a pending-unique-index race to the stable conflict. */
  protected async pendingConflict(
    organizationId: string, email: string, error: unknown,
  ): Promise<never> {
    if ((error as { code?: string }).code === '23505') {
      const pending = await this.dataSource.query(
        `SELECT id FROM human_invites
          WHERE organization_id = $1 AND email = $2 AND status = 'pending'`,
        [organizationId, email],
      ) as Row[];
      if (pending.length > 0) throw alreadyPending(String(pending[0].id));
    }
    throw error;
  }

  protected async createInviteTx(
    manager: EntityManager, input: CreateInviteInput,
  ): Promise<InviteWithMeta> {
    if (input.grantThreadIds.length > 0) {
      const threads = (await manager.query(
        `SELECT id FROM threads
          WHERE id = ANY($1::uuid[]) AND tenant_id = $2`,
        [input.grantThreadIds, input.organizationId],
      )) as Row[];
      if (threads.length !== input.grantThreadIds.length) throw threadNotFound();
    }
    const member = (await manager.query(
      `SELECT m.user_id FROM organization_members m
         JOIN "user" u ON u.id = m.user_id
        WHERE m.organization_id = $1 AND lower(u.email) = $2`,
      [input.organizationId, input.email],
    )) as Row[];
    if (member.length > 0) throw alreadyMember();
    await this.expireStale(manager, input.now, {
      organizationId: input.organizationId,
    });
    const pending = (await manager.query(
      `SELECT id FROM human_invites
        WHERE organization_id = $1 AND email = $2 AND status = 'pending'`,
      [input.organizationId, input.email],
    )) as Row[];
    if (pending.length > 0) throw alreadyPending(String(pending[0].id));
    const inserted = (await manager.query(
      `INSERT INTO human_invites
         (organization_id, email, role, token_hash, invited_by_user_id,
          status, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6)
       RETURNING ${INVITE_COLS}`,
      [input.organizationId, input.email, input.role, input.tokenHash,
       input.invitedByUserId, input.expiresAt],
    )) as Row[];
    const invite = toInvite(inserted[0]);
    for (const threadId of input.grantThreadIds) {
      await manager.query(
        `INSERT INTO human_invite_grants
           (invite_id, organization_id, thread_id, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [invite.id, invite.organizationId, threadId, input.grantExpiresAt],
      );
    }
    await this.addMail(manager, invite, input.outboxPayloadCiphertext, input.now);
    await this.auditTx(manager, inviteAudit(invite,
      `human:${input.invitedByUserId}`, 'identity.invite_created',
      { role: invite.role, grantCount: input.grantThreadIds.length },
      input.now));
    return this.meta(manager, invite);
  }

  /**
   * Cancel active mail for one or more invites.
   *
   * Locking: outbox rows lock in outbox-id order (the global
   * order every multi-row outbox mutation uses), blocking —
   * cancellation must win over a concurrent claim, and resend
   * inserts a replacement row under the active-mail unique
   * index, so skipping a locked row is not an option. This
   * cannot deadlock against claimDueMail: the worker locks
   * SKIP LOCKED (never waits on a row held here) and wants no
   * invite/grant/binding rows, so a cancel waiting on a
   * worker-held row always progresses once the worker commits.
   * Ordered locking also keeps two concurrent sweeps/cancels
   * from inverting against each other.
   */
  protected async cancelMail(
    manager: EntityManager, inviteIds: string[],
  ): Promise<void> {
    if (inviteIds.length === 0) return;
    const locked = (await manager.query(
      `SELECT id FROM identity_mail_outbox
        WHERE invite_id = ANY($1::uuid[])
          AND status IN ('pending', 'sending')
        ORDER BY id
        FOR UPDATE`,
      [inviteIds],
    )) as Row[];
    if (locked.length === 0) return;
    await manager.query(
      `UPDATE identity_mail_outbox
          SET status = 'cancelled', payload_ciphertext = NULL, updated_at = now()
        WHERE id = ANY($1::uuid[])
          AND status IN ('pending', 'sending')`,
      [locked.map((r) => String(r.id))],
    );
  }

  protected async addMail(
    manager: EntityManager, invite: InviteRecord, payload: string, now: Date,
  ): Promise<void> {
    await manager.query(
      `INSERT INTO identity_mail_outbox
         (organization_id, invite_id, kind, recipient_email,
          payload_ciphertext, status, attempts, max_attempts, next_attempt_at)
       VALUES ($1, $2, 'invite', $3, $4, 'pending', 0, 5, $5)`,
      [invite.organizationId, invite.id, invite.email, payload, now],
    );
  }

  /** Membership + grants + accepted + cleanup + audit, in-tx. */
  protected async finalizeAccept(
    manager: EntityManager, invite: InviteRecord, userId: string,
    method: 'password' | 'google', now: Date,
  ): Promise<AcceptOutcome> {
    const member = (await manager.query(
      `INSERT INTO organization_members (organization_id, user_id, role, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (organization_id, user_id) DO UPDATE SET
         role = CASE WHEN organization_members.role = 'owner'
                     THEN 'owner' ELSE EXCLUDED.role END,
         status = 'active', updated_at = now()
       RETURNING role`,
      [invite.organizationId, userId, invite.role],
    )) as Row[];
    const grants = (await manager.query(
      `INSERT INTO human_thread_grants
         (organization_id, user_id, thread_id, granted_by_user_id, expires_at)
       SELECT g.organization_id, $2, g.thread_id,
              CASE WHEN EXISTS (
                SELECT 1 FROM organization_members m
                 WHERE m.organization_id = g.organization_id
                   AND m.user_id = $3)
              THEN $3 ELSE NULL END,
              g.expires_at
         FROM human_invite_grants g WHERE g.invite_id = $1
       ON CONFLICT (organization_id, user_id, thread_id)
         WHERE revoked_at IS NULL DO NOTHING
       RETURNING id`,
      [invite.id, userId, invite.invitedByUserId],
    )) as Row[];
    const grantTotal = (await manager.query(
      'SELECT count(*)::int AS n FROM human_invite_grants WHERE invite_id = $1',
      [invite.id],
    )) as Row[];
    await manager.query(
      'DELETE FROM human_invite_grants WHERE invite_id = $1', [invite.id]);
    await manager.query(
      'DELETE FROM identity_invite_bindings WHERE invite_id = $1', [invite.id]);
    await this.cancelMail(manager, [invite.id]);
    const [updated] = (await manager.query(
      `UPDATE human_invites
          SET status = 'accepted', accepted_at = $1,
              accepted_user_id = $2, updated_at = $1
        WHERE id = $3 RETURNING ${INVITE_COLS}`,
      [now, userId, invite.id],
    )) as [Row[], number];
    const accepted = toInvite(updated[0]);
    await this.auditTx(manager, inviteAudit(accepted, `human:${userId}`,
      'identity.invite_accepted',
      { role: invite.role, method, grantCount: Number(grantTotal[0].n) },
      now));
    void grants;
    return {
      invite: accepted, userId,
      membershipRole: member[0].role as AcceptOutcome['membershipRole'],
      grantCount: Number(grantTotal[0].n),
    };
  }
}
