/**
 * Mail outbox worker (Slice 2 invite, Slice 4 password reset +
 * real transport): drains identity_mail_outbox to the configured
 * adapter (sink discards; SMTP sends) with bounded retry and a
 * claim lease, so a restart neither loses mail nor resends beyond
 * at-least-once claim semantics. Payloads are decrypted in memory
 * only (keyring: current + previous keys), never logged; failures
 * record a stable error code, never the provider message (which
 * could contain the recipient or URL). Terminal `failed` rows are
 * the dead-letter record, payload wiped, visible via health().
 */
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { IdentityConfig } from './identity-config';
import { normalizeEmail, type IdentityClock } from './identity.types';
import {
  decryptOutboxPayload,
  encryptOutboxPayload,
} from './invite-crypto';
import type { InviteStore } from './invite-store';
import {
  MAIL_OUTBOX_BACKOFF_MINUTES,
  type MailOutboxKind,
  type MailOutboxStatus,
} from './invite.types';
import type { IdentityMailKind } from './sink-mail.adapter';

export interface MailSender {
  send(input: {
    to: string;
    kind: IdentityMailKind;
    actionUrl: string;
  }): Promise<void>;
}

export interface MailOutboxHealth {
  transport: 'sink' | 'smtp';
  mailEnabled: boolean;
  counts: Array<{ kind: string; status: MailOutboxStatus; count: number }>;
  /** Terminal failures awaiting operator attention (dead letter). */
  deadLetter: number;
}

/**
 * Rewrite the library reset URL to the Relay fragment shape
 * (`/reset-password#token=...`, like invite links): the library
 * URL carries the token in path/query, which would land in nginx
 * access logs when clicked and needs a GET allowlist entry.
 * Fragments never reach a server. Unparseable URL = fail closed
 * (no mail) rather than sending a log-leaking link.
 */
export function rewriteResetActionUrl(
  baseUrl: string,
  libraryUrl: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(libraryUrl);
  } catch {
    throw new Error('password reset URL unparseable');
  }
  let token = parsed.searchParams.get('token');
  if (!token) {
    const match = parsed.pathname.match(/reset-password\/([^/]+)\/?$/);
    if (match) {
      try { token = decodeURIComponent(match[1]); } catch { token = match[1]; }
    }
  }
  if (!token) throw new Error('password reset URL has no token');
  return `${baseUrl.replace(/\/$/, '')}/reset-password#token=${encodeURIComponent(token)}`;
}

const DRAIN_INTERVAL_MS = 30 * 1000;
const DRAIN_BATCH = 20;

@Injectable()
export class MailOutboxService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private draining = false;

  constructor(
    private readonly store: InviteStore,
    private readonly mail: MailSender,
    private readonly config: IdentityConfig,
    private readonly clock: IdentityClock,
    /** Test seam: replace the configured sender (failing sender). */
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
    const closable = this.mail as { close?: () => void };
    closable.close?.();
  }

  /** Fire-and-forget drain after invite create/resend/reset. */
  kick(): void {
    void this.drainOnce().catch(() => undefined);
  }

  /**
   * Enqueue a password-reset action URL (Better Auth callback).
   * The URL exists only as keyring-encrypted outbox payload; it is
   * never logged and never sent synchronously, so a crash between
   * reset request and delivery still delivers (or dead-letters
   * visibly) instead of silently dropping the mail.
   */
  async enqueuePasswordReset(email: string, actionUrl: string): Promise<void> {
    if (!this.config.outboxKeyring) {
      throw new Error('outbox keyring not configured');
    }
    await this.store.enqueuePasswordResetMail({
      recipientEmail: normalizeEmail(email),
      outboxPayloadCiphertext: encryptOutboxPayload(
        this.config.outboxKeyring,
        rewriteResetActionUrl(this.config.baseUrl, actionUrl)),
      now: new Date(this.clock.now()),
    });
    this.kick();
  }

  /** Counts by kind/status; no recipient, URL or payload material. */
  async health(): Promise<MailOutboxHealth> {
    const counts = await this.store.mailOutboxStats();
    return {
      transport: this.config.mailTransport,
      mailEnabled: this.config.mailEnabled,
      counts,
      deadLetter: counts
        .filter((row) => row.status === 'failed')
        .reduce((sum, row) => sum + row.count, 0),
    };
  }

  /** Claim and deliver due mail once. Returns rows processed. */
  async drainOnce(): Promise<number> {
    if (!this.config.enabled || this.draining) return 0;
    this.draining = true;
    try {
      const now = new Date(this.clock.now());
      const claimed = await this.store.claimDueMail(now, DRAIN_BATCH);
      for (const row of claimed) {
        await this.deliver(row.id, row.kind, row.recipientEmail,
          row.payloadCiphertext, row.attempts, row.maxAttempts);
      }
      return claimed.length;
    } finally {
      this.draining = false;
    }
  }

  private async deliver(
    id: string,
    kind: MailOutboxKind,
    recipientEmail: string,
    payloadCiphertext: string | null,
    attempts: number,
    maxAttempts: number,
  ): Promise<void> {
    const now = new Date(this.clock.now());
    try {
      if (!payloadCiphertext || !this.config.outboxKeyring) {
        throw new Error('payload unavailable');
      }
      const actionUrl = decryptOutboxPayload(
        this.config.outboxKeyring, payloadCiphertext);
      const sender = this.sender ?? this.mail;
      await sender.send({ to: recipientEmail, kind, actionUrl });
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
