/**
 * Sink mail adapter (spec §8): the only mail adapter in Slice 1.
 *
 * Invite/reset URLs are NEVER logged and never stored — the sink
 * records only recipient + kind + time so tests can prove a mail
 * would have been sent, and discards the URL/token entirely. Real
 * delivery (Resend/SMTP, SPF/DKIM/DMARC) is a separate Owner
 * decision; enabling IDENTITY_MAIL_ENABLED with this adapter does
 * not deliver mail to real users.
 */
import { Injectable } from '@nestjs/common';

export type IdentityMailKind = 'password-reset' | 'invite';

export interface SentMailRecord {
  to: string;
  kind: IdentityMailKind;
  at: string;
}

@Injectable()
export class SinkMailAdapter {
  private readonly records: SentMailRecord[] = [];

  /**
   * Accept a mail for delivery. The action URL is deliberately not
   * a parameter of the stored record and is never printed.
   */
  async send(input: {
    to: string;
    kind: IdentityMailKind;
    actionUrl: string;
  }): Promise<void> {
    void input.actionUrl; // discarded: no log, no storage (spec §7/§8)
    this.records.push({
      to: input.to,
      kind: input.kind,
      at: new Date().toISOString(),
    });
  }

  /** Test/inspection view: metadata only, no URLs or tokens. */
  sent(): readonly SentMailRecord[] {
    return [...this.records];
  }

  clear(): void {
    this.records.length = 0;
  }
}
