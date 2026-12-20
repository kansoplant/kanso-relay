/**
 * PostgreSQL mail-outbox operations (Slice 2 invite mail, Slice 4
 * password-reset mail), split from PgInviteStore for ES-21 line
 * limits. Claim/cancel lock order is global outbox-id order with
 * SKIP LOCKED (see claimDueMail) so worker and cancel/sweep never
 * deadlock; terminal rows wipe payloads (dead letter).
 */
import type { InviteStore } from './invite-store';
import type { MailOutboxRecord } from './invite.types';
import { PgInviteStoreBase, toMail, type Row } from './pg-invite-base';

export abstract class PgMailStore extends PgInviteStoreBase {
  async enqueuePasswordResetMail(
    input: Parameters<InviteStore['enqueuePasswordResetMail']>[0],
  ): Promise<string> {
    return this.dataSource.transaction(async (manager) => {
      // Supersede still-pending reset mail for this recipient so
      // only the freshest link is deliverable; payloads wiped.
      // Rows lock in id order (same global order as claim/cancel).
      await manager.query(
        `UPDATE identity_mail_outbox
            SET status = 'cancelled', payload_ciphertext = NULL,
                updated_at = $1
          WHERE id IN (
            SELECT id FROM identity_mail_outbox
             WHERE kind = 'password-reset' AND recipient_email = $2
               AND status = 'pending'
             ORDER BY id FOR UPDATE)`,
        [input.now, input.recipientEmail],
      );
      const [rows] = (await manager.query(
        `INSERT INTO identity_mail_outbox
           (organization_id, invite_id, kind, recipient_email,
            payload_ciphertext, status, attempts, max_attempts,
            next_attempt_at, created_at, updated_at)
         VALUES (NULL, NULL, 'password-reset', $1, $2, 'pending',
                 0, 5, $3, $3, $3)
         RETURNING id`,
        [input.recipientEmail, input.outboxPayloadCiphertext, input.now],
      )) as [Row[], number];
      return String(rows[0].id);
    });
  }

  async mailOutboxStats() {
    const rows = (await this.dataSource.query(
      `SELECT kind, status, COUNT(*)::int AS count
         FROM identity_mail_outbox GROUP BY kind, status
        ORDER BY kind, status`,
    )) as Row[];
    return rows.map((row) => ({
      kind: String(row.kind),
      status: row.status as MailOutboxRecord['status'],
      count: Number(row.count),
    }));
  }

  async claimDueMail(now: Date, limit: number): Promise<MailOutboxRecord[]> {
    return this.dataSource.transaction(async (manager) => {
      // Lock order: the exhausted phase locks outbox rows in
      // outbox-id order — the same global order cancelMail
      // uses — and both phases lock SKIP LOCKED, so the worker
      // never waits on a row a cancel/sweep holds. A plain
      // blocking exhausted UPDATE locked in scan order and
      // deadlocked (40P01) against an expiry sweep cancelling
      // the same rows in invite order. A skipped row is
      // mid-cancel/mid-claim in another transaction; if that
      // transaction rolls back, the next drain settles it.
      const [exhausted] = (await manager.query(
        `UPDATE identity_mail_outbox
            SET status = 'failed', payload_ciphertext = NULL,
                last_error_code = 'mail_attempts_exhausted', updated_at = $1
          WHERE id IN (
            SELECT id FROM identity_mail_outbox
             WHERE status = 'sending' AND next_attempt_at <= $1
               AND attempts >= max_attempts
             ORDER BY id
             FOR UPDATE SKIP LOCKED)
            AND status = 'sending' AND next_attempt_at <= $1
            AND attempts >= max_attempts
          RETURNING invite_id, organization_id`,
        [now],
      )) as [Row[], number];
      for (const row of exhausted) {
        // Password-reset rows have no invite/tenant to audit against;
        // their terminal state is the dead-letter record itself.
        if (!row.invite_id || !row.organization_id) continue;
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
             ORDER BY next_attempt_at, id LIMIT $2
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
        if (rows[0]?.invite_id && rows[0]?.organization_id) {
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
