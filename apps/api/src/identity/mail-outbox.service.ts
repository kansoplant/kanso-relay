/**
 * Mail outbox worker (Slice 2): drains identity_mail_outbox to
 * the mail adapter with bounded retry. The only adapter today is
 * the sink (spec §8: real delivery is a separate Owner decision),
 * which records recipient+kind and discards the action URL.
 * Payloads are decrypted in memory only, never logged; failures
 * record a stable error code, never the provider message (which
 * could contain the recipient or URL).
 */
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { IdentityConfig } from './identity-config';
import type { IdentityClock } from './identity.types';
import { decryptOutboxPayload } from './invite-crypto';
import type { InviteStore } from './invite-store';
import { MAIL_OUTBOX_BACKOFF_MINUTES } from './invite.types';
import type { SinkMailAdapter } from './sink-mail.adapter';

export interface MailSender {
  send(input: {
    to: string;
    kind: 'invite';
    actionUrl: string;
  }): Promise<void>;
}

const DRAIN_INTERVAL_MS = 30 * 1000;
const DRAIN_BATCH = 20;

@Injectable()
export class MailOutboxService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private draining = false;

  constructor(
    private readonly store: InviteStore,
    private readonly mail: SinkMailAdapter,
    private readonly config: IdentityConfig,
    private readonly clock: IdentityClock,
    /** Test seam: replace the sink with a failing sender. */
    private readonly sender: MailSender | null = null,
  ) {}

  onModuleInit(): void {
    if (!this.config.enabled || this.timer) return;
    this.timer = setInterval(() => {
      void this.drainOnce().catch(() => undefined);
    }, DRAIN_INTERVAL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Fire-and-forget drain after invite create/resend. */
  kick(): void {
    void this.drainOnce().catch(() => undefined);
  }

  /** Claim and deliver due mail once. Returns rows processed. */
  async drainOnce(): Promise<number> {
    if (!this.config.enabled || this.draining) return 0;
    this.draining = true;
    try {
      const now = new Date(this.clock.now());
      const claimed = await this.store.claimDueMail(now, DRAIN_BATCH);
      for (const row of claimed) {
        await this.deliver(row.id, row.recipientEmail,
          row.payloadCiphertext, row.attempts, row.maxAttempts);
      }
      return claimed.length;
    } finally {
      this.draining = false;
    }
  }

  private async deliver(
    id: string,
    recipientEmail: string,
    payloadCiphertext: string | null,
    attempts: number,
    maxAttempts: number,
  ): Promise<void> {
    const now = new Date(this.clock.now());
    try {
      if (!payloadCiphertext || !this.config.outboxKey) {
        throw new Error('payload unavailable');
      }
      const actionUrl = decryptOutboxPayload(
        this.config.outboxKey, payloadCiphertext);
      const sender = this.sender ?? this.mail;
      await sender.send({ to: recipientEmail, kind: 'invite', actionUrl });
      await this.store.completeMail({
        id, sent: true, errorCode: null, nextAttemptAt: null, now,
      });
    } catch {
      // Stable code only: provider errors may embed email/URL.
      const terminal = attempts >= maxAttempts;
      const backoffMinutes = MAIL_OUTBOX_BACKOFF_MINUTES[
        Math.min(attempts - 1, MAIL_OUTBOX_BACKOFF_MINUTES.length - 1)];
      await this.store.completeMail({
        id,
        sent: false,
        errorCode: terminal ? 'mail_attempts_exhausted' : 'mail_send_failed',
        nextAttemptAt: terminal
          ? null
          : new Date(now.getTime() + backoffMinutes * 60 * 1000),
        now,
      }).catch(() => undefined);
    }
  }
}
