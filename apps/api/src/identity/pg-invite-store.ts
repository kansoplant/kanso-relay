/**
 * PostgreSQL invite store (Slice 2): public operations, each one
 * DB transaction (see pg-invite-base.ts for the shared helpers).
 * Invite rows lock FOR UPDATE so concurrent accept/resend/revoke
 * serialize and exactly one transition wins; partial unique
 * indexes are the DB backstops. Cross-tenant ids look exactly
 * like missing ids (404, no existence leak).
 */
import { HttpStatus } from '@nestjs/common';
import type { DataSource, EntityManager } from 'typeorm';
import type { AuditService } from '../audit/audit.service';
import { normalizeEmail } from './identity.types';
import {
  alreadyMember, alreadyPending, inviteAudit, threadNotFound,
  type AcceptOutcome, type CreateInviteInput, type InviteStore,
  type InviteWithMeta,
} from './invite-store';
import {
  InviteError, assertInvitePending, inviteEmailMismatch, inviteNotFound,
  type InviteAuditRecord, type InviteRecord, type InviteStatus,
  type MailOutboxRecord,
} from './invite.types';
import {
  INVITE_COLS, PgInviteStoreBase, toInvite, toMail, type Row,
} from './pg-invite-base';

export class PgInviteStore extends PgInviteStoreBase implements InviteStore {
  readonly kind = 'postgres' as const;

  constructor(dataSource: DataSource, audit: AuditService | null = null) {
    super(dataSource, audit);
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return fn(); // DB row locks + unique indexes serialize.
  }

  auditLog(): InviteAuditRecord[] {
    return []; // PostgreSQL audits live in audit_logs.
  }

  async createInvite(input: CreateInviteInput): Promise<InviteWithMeta> {
    try {
      return await this.dataSource.transaction(async (manager) => {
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
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        const pending = await this.dataSource.query(
          `SELECT id FROM human_invites
            WHERE organization_id = $1 AND email = $2 AND status = 'pending'`,
          [input.organizationId, input.email],
        ) as Row[];
        if (pending.length > 0) throw alreadyPending(String(pending[0].id));
      }
      throw error;
    }
  }

  async listInvites(orgId: string, status: InviteStatus | null, now: Date): Promise<InviteWithMeta[]> {
    return this.dataSource.transaction(async (manager) => {
      await this.expireStale(manager, now, { organizationId: orgId });
      const rows = (await manager.query(
        `SELECT ${INVITE_COLS} FROM human_invites
          WHERE organization_id = $1
            AND ($2::varchar IS NULL OR status = $2)
          ORDER BY created_at DESC LIMIT 200`,
        [orgId, status],
      )) as Row[];
      const out: InviteWithMeta[] = [];
      for (const row of rows) out.push(await this.meta(manager, toInvite(row)));
      return out;
    });
  }

  async getInvite(orgId: string, inviteId: string, now: Date): Promise<InviteWithMeta | null> {
    return this.dataSource.transaction(async (manager) => {
      await this.expireStale(manager, now, { organizationId: orgId, inviteId });
      const rows = (await manager.query(
        `SELECT ${INVITE_COLS} FROM human_invites
          WHERE id = $1 AND organization_id = $2`,
        [inviteId, orgId],
      )) as Row[];
      return rows[0] ? this.meta(manager, toInvite(rows[0])) : null;
    });
  }

  private async lockInvite(
    manager: EntityManager, where: string, params: unknown[], now: Date,
  ): Promise<InviteRecord> {
    const rows = (await manager.query(
      `SELECT ${INVITE_COLS} FROM human_invites WHERE ${where} FOR UPDATE`,
      params,
    )) as Row[];
    if (!rows[0]) throw inviteNotFound();
    let invite = toInvite(rows[0]);
    if (invite.status === 'pending' && invite.expiresAt.getTime() <= now.getTime()) {
      await this.expireStale(manager, now, {
        organizationId: invite.organizationId, inviteId: invite.id,
      });
      invite = { ...invite, status: 'expired' };
    }
    return invite;
  }

  async resendInvite(input: Parameters<InviteStore['resendInvite']>[0]): Promise<InviteWithMeta> {
    return this.dataSource.transaction(async (manager) => {
      const invite = await this.lockInvite(manager,
        'id = $1 AND organization_id = $2',
        [input.inviteId, input.organizationId], input.now);
      assertInvitePending(invite, input.now);
      const [updated] = (await manager.query(
        `UPDATE human_invites
            SET token_hash = $1, expires_at = $2, updated_at = $3
          WHERE id = $4 RETURNING ${INVITE_COLS}`,
        [input.newTokenHash, input.expiresAt, input.now, invite.id],
      )) as [Row[], number];
      await manager.query(
        'DELETE FROM identity_invite_bindings WHERE invite_id = $1', [invite.id]);
      await this.cancelMail(manager, invite.id);
      const next = toInvite(updated[0]);
      await this.addMail(manager, next, input.outboxPayloadCiphertext, input.now);
      await this.auditTx(manager, inviteAudit(next,
        `human:${input.actorUserId}`, 'identity.invite_resent',
        { role: next.role }, input.now));
      return this.meta(manager, next);
    });
  }

  async revokeInvite(input: Parameters<InviteStore['revokeInvite']>[0]): Promise<InviteWithMeta> {
    return this.dataSource.transaction(async (manager) => {
      let invite = await this.lockInvite(manager,
        'id = $1 AND organization_id = $2',
        [input.inviteId, input.organizationId], input.now);
      if (invite.status === 'accepted') assertInvitePending(invite, input.now);
      if (invite.status === 'pending') {
        const [updated] = (await manager.query(
          `UPDATE human_invites SET status = 'revoked', updated_at = $1
            WHERE id = $2 RETURNING ${INVITE_COLS}`,
          [input.now, invite.id],
        )) as [Row[], number];
        invite = toInvite(updated[0]);
        await manager.query(
          'DELETE FROM human_invite_grants WHERE invite_id = $1', [invite.id]);
        await manager.query(
          'DELETE FROM identity_invite_bindings WHERE invite_id = $1', [invite.id]);
        await this.cancelMail(manager, invite.id);
        await this.auditTx(manager, inviteAudit(invite,
          `human:${input.actorUserId}`, 'identity.invite_revoked',
          { role: invite.role }, input.now));
      }
      return this.meta(manager, invite);
    });
  }

  async findByTokenHash(tokenHash: string, now: Date): Promise<InviteRecord | null> {
    return this.dataSource.transaction(async (manager) => {
      const rows = (await manager.query(
        `SELECT ${INVITE_COLS} FROM human_invites WHERE token_hash = $1`,
        [tokenHash],
      )) as Row[];
      if (!rows[0]) return null;
      const invite = toInvite(rows[0]);
      if (invite.status === 'pending' && invite.expiresAt.getTime() <= now.getTime()) {
        await this.expireStale(manager, now, {
        organizationId: invite.organizationId, inviteId: invite.id,
      });
        return { ...invite, status: 'expired' as const };
      }
      return invite;
    });
  }

  async acceptPassword(input: Parameters<InviteStore['acceptPassword']>[0]) {
    return this.dataSource.transaction(async (manager) => {
      const invite = await this.lockInvite(manager, 'token_hash = $1',
        [input.tokenHash], input.now);
      assertInvitePending(invite, input.now);
      if (input.expectedEmail !== null &&
          normalizeEmail(input.expectedEmail) !== invite.email) {
        throw inviteEmailMismatch();
      }
      // Library user/account rows are written by the adapter on
      // this same transaction connection (atomic acceptance).
      const { userId, created } = await input.createUser(
        manager.queryRunner, invite);
      const outcome = await this.finalizeAccept(
        manager, invite, userId, 'password', input.now);
      return { ...outcome, createdUser: created };
    });
  }

  async createBinding(input: Parameters<InviteStore['createBinding']>[0]) {
    return this.dataSource.transaction(async (manager) => {
      const invite = await this.lockInvite(manager, 'token_hash = $1',
        [input.tokenHash], input.now);
      assertInvitePending(invite, input.now);
      const inserted = (await manager.query(
        `INSERT INTO identity_invite_bindings
           (invite_id, organization_id, secret_hash, expires_at)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [invite.id, invite.organizationId, input.secretHash, input.expiresAt],
      )) as Row[];
      await this.auditTx(manager, inviteAudit(invite, 'system',
        'identity.invite_google_start', { role: invite.role }, input.now));
      return { invite, bindingId: String(inserted[0].id) };
    });
  }

  async acceptGoogle(input: Parameters<InviteStore['acceptGoogle']>[0]): Promise<AcceptOutcome> {
    return this.dataSource.transaction(async (manager) => {
      // Lock order is invite row first, binding second — the
      // same order resend/revoke/expire use when they delete
      // bindings, so concurrent transitions serialize instead
      // of deadlocking. The unlocked probe only finds the
      // invite id; state is re-checked under both locks.
      const probe = (await manager.query(
        `SELECT invite_id FROM identity_invite_bindings
          WHERE secret_hash = $1`,
        [input.bindingSecretHash],
      )) as Row[];
      if (!probe[0]) {
        throw new InviteError(HttpStatus.GONE, 'invite_binding_expired',
          'Invite sign-in link has expired; start again from the invite');
      }
      const invite = await this.lockInvite(manager, 'id = $1',
        [probe[0].invite_id], input.now);
      const bindings = (await manager.query(
        `SELECT id, invite_id, expires_at, consumed_at
           FROM identity_invite_bindings WHERE secret_hash = $1 FOR UPDATE`,
        [input.bindingSecretHash],
      )) as Row[];
      const binding = bindings[0];
      if (!binding || binding.consumed_at !== null ||
          new Date(binding.expires_at as string).getTime() <= input.now.getTime()) {
        throw new InviteError(HttpStatus.GONE, 'invite_binding_expired',
          'Invite sign-in link has expired; start again from the invite');
      }
      assertInvitePending(invite, input.now);
      if (normalizeEmail(input.sessionEmail) !== invite.email) {
        throw inviteEmailMismatch();
      }
      await manager.query(
        'UPDATE identity_invite_bindings SET consumed_at = $1 WHERE id = $2',
        [input.now, binding.id],
      );
      return this.finalizeAccept(manager, invite, input.sessionUserId, 'google', input.now);
    });
  }

  async claimDueMail(now: Date, limit: number): Promise<MailOutboxRecord[]> {
    return this.dataSource.transaction(async (manager) => {
      const [exhausted] = (await manager.query(
        `UPDATE identity_mail_outbox
            SET status = 'failed', payload_ciphertext = NULL,
                last_error_code = 'mail_attempts_exhausted', updated_at = $1
          WHERE status = 'sending' AND next_attempt_at <= $1
            AND attempts >= max_attempts
          RETURNING invite_id, organization_id`,
        [now],
      )) as [Row[], number];
      for (const row of exhausted) {
        await this.auditTx(manager, {
          tenantId: String(row.organization_id), actor: 'system',
          action: 'identity.invite_mail_failed', targetType: 'human_invite',
          targetId: String(row.invite_id), metadata: null,
          at: now.toISOString(),
        });
      }
      const [claimed] = (await manager.query(
        `UPDATE identity_mail_outbox
            SET status = 'sending', attempts = attempts + 1,
                next_attempt_at = $1::timestamptz + interval '10 minutes',
                updated_at = $1
          WHERE id IN (
            SELECT id FROM identity_mail_outbox
             WHERE status IN ('pending', 'sending')
               AND next_attempt_at <= $1 AND attempts < max_attempts
             ORDER BY next_attempt_at LIMIT $2
             FOR UPDATE SKIP LOCKED)
          RETURNING *`,
        [now, limit],
      )) as [Row[], number];
      return claimed.map(toMail);
    });
  }

  async completeMail(input: Parameters<InviteStore['completeMail']>[0]): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      if (input.sent) {
        await manager.query(
          `UPDATE identity_mail_outbox
              SET status = 'sent', sent_at = $1, payload_ciphertext = NULL,
                  last_error_code = NULL, updated_at = $1
            WHERE id = $2 AND status = 'sending'`,
          [input.now, input.id],
        );
      } else if (input.nextAttemptAt !== null) {
        await manager.query(
          `UPDATE identity_mail_outbox
              SET status = 'pending', next_attempt_at = $1,
                  last_error_code = $2, updated_at = $3
            WHERE id = $4 AND status = 'sending'`,
          [input.nextAttemptAt, input.errorCode, input.now, input.id],
        );
      } else {
        const [rows] = (await manager.query(
          `UPDATE identity_mail_outbox
              SET status = 'failed', payload_ciphertext = NULL,
                  last_error_code = $1, updated_at = $2
            WHERE id = $3 AND status = 'sending'
            RETURNING invite_id, organization_id`,
          [input.errorCode, input.now, input.id],
        )) as [Row[], number];
        if (rows[0]) {
          await this.auditTx(manager, {
            tenantId: String(rows[0].organization_id), actor: 'system',
            action: 'identity.invite_mail_failed',
            targetType: 'human_invite',
            targetId: String(rows[0].invite_id), metadata: null,
            at: input.now.toISOString(),
          });
        }
      }
    });
  }
}
