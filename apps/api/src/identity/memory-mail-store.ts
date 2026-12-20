/**
 * Memory mail-outbox operations (tests only), split from
 * MemoryInviteStore for ES-21 line limits. Semantics mirror
 * PgMailStore: supersede pending reset mail, claim lease,
 * bounded retry, terminal payload wipe.
 */
import { randomUUID } from 'node:crypto';
import { inviteAudit, type InviteStore } from './invite-store';
import type {
  InviteAuditRecord,
  InviteRecord,
  MailOutboxRecord,
} from './invite.types';

export abstract class MemoryMailStore {
  protected abstract outbox: MailOutboxRecord[];
  protected abstract invites: Map<string, InviteRecord>;
  protected abstract audits: InviteAuditRecord[];
  abstract runExclusive<T>(fn: () => Promise<T>): Promise<T>;

  async enqueuePasswordResetMail(
    input: Parameters<InviteStore['enqueuePasswordResetMail']>[0],
  ): Promise<string> {
    return this.runExclusive(async () => {
      for (const mail of this.outbox) {
        if (
          mail.kind === 'password-reset' &&
          mail.recipientEmail === input.recipientEmail &&
          mail.status === 'pending'
        ) {
          mail.status = 'cancelled';
          mail.payloadCiphertext = null;
          mail.updatedAt = input.now;
        }
      }
      const row: MailOutboxRecord = {
        id: randomUUID(), organizationId: null, inviteId: null,
        kind: 'password-reset', recipientEmail: input.recipientEmail,
        payloadCiphertext: input.outboxPayloadCiphertext,
        status: 'pending', attempts: 0, maxAttempts: 5,
        nextAttemptAt: input.now, lastErrorCode: null,
        createdAt: input.now, updatedAt: input.now, sentAt: null,
      };
      this.outbox.push(row);
      return row.id;
    });
  }

  async mailOutboxStats() {
    const counts = new Map<string, number>();
    for (const mail of this.outbox) {
      const key = `${mail.kind}:${mail.status}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts.entries()].map(([key, count]) => {
      const [kind, status] = key.split(':');
      return { kind, status: status as MailOutboxRecord['status'], count };
    });
  }

  async claimDueMail(now: Date, limit: number): Promise<MailOutboxRecord[]> {
    return this.runExclusive(async () => {
      for (const mail of this.outbox) {
        if (mail.status === 'sending' && mail.nextAttemptAt.getTime() <= now.getTime() &&
            mail.attempts >= mail.maxAttempts) {
          mail.status = 'failed'; mail.payloadCiphertext = null;
          mail.lastErrorCode = 'mail_attempts_exhausted'; mail.updatedAt = now;
        }
      }
      const due = this.outbox
        .filter((m) => (m.status === 'pending' || m.status === 'sending') &&
          m.nextAttemptAt.getTime() <= now.getTime() && m.attempts < m.maxAttempts)
        .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())
        .slice(0, limit);
      for (const mail of due) {
        mail.status = 'sending';
        mail.attempts += 1;
        mail.nextAttemptAt = new Date(now.getTime() + 10 * 60 * 1000);
        mail.updatedAt = now;
      }
      return due.map((m) => ({ ...m }));
    });
  }

  async completeMail(input: Parameters<InviteStore['completeMail']>[0]): Promise<void> {
    return this.runExclusive(async () => {
      const mail = this.outbox.find((m) => m.id === input.id);
      if (!mail || mail.status === 'cancelled') return;
      mail.updatedAt = input.now;
      if (input.sent) {
        mail.status = 'sent'; mail.sentAt = input.now;
        mail.payloadCiphertext = null; mail.lastErrorCode = null;
      } else if (input.nextAttemptAt !== null) {
        mail.status = 'pending'; mail.nextAttemptAt = input.nextAttemptAt;
        mail.lastErrorCode = input.errorCode;
      } else {
        mail.status = 'failed'; mail.payloadCiphertext = null;
        mail.lastErrorCode = input.errorCode;
        const invite = mail.inviteId
          ? this.invites.get(mail.inviteId)
          : undefined;
        if (invite) {
          this.audits.push(inviteAudit(invite, 'system',
            'identity.invite_mail_failed', { role: invite.role }, input.now));
        }
      }
    });
  }
}
