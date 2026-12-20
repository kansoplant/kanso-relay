/**
 * SMTP mail adapter (Slice 4): the one real delivery adapter behind
 * the transactional outbox. Relay speaks plain SMTP configured
 * entirely from the environment (host/port/TLS/user/password/from),
 * so the provider is replaceable by configuration — Resend on the
 * trial subdomain, another transactional service, or a customer's
 * own mail server for SME installs (slice4 spec §2.1). No provider
 * SDK, no account creation, no DNS work in code.
 *
 * Templates are Vietnamese, carry only the one-time action URL,
 * and never conversation content (M9 spec §8). The URL/token is
 * never logged; send failures throw and the outbox worker records
 * only a stable error code (provider messages can embed the
 * recipient or URL).
 */
import { Injectable } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';
import type { SmtpConfig } from './identity-config';
import type { IdentityMailKind } from './sink-mail.adapter';

export interface MailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Test seam: anything that can hand one message to a transport. */
export interface SmtpTransport {
  sendMail(message: MailMessage): Promise<unknown>;
  close?(): void;
}

const TEMPLATES: Record<
  IdentityMailKind,
  { subject: string; intro: string; action: string; expiry: string }
> = {
  invite: {
    subject: 'Lời mời tham gia KANSO Relay',
    intro: 'Bạn được mời tham gia KANSO Relay.',
    action: 'Mở liên kết để nhận lời mời',
    expiry: 'Liên kết có hiệu lực 7 ngày và chỉ dùng được một lần.',
  },
  'password-reset': {
    subject: 'Đặt lại mật khẩu KANSO Relay',
    intro: 'Bạn (hoặc ai đó) đã yêu cầu đặt lại mật khẩu KANSO Relay.',
    action: 'Mở liên kết để đặt mật khẩu mới',
    expiry:
      'Liên kết có thời hạn ngắn và chỉ dùng được một lần. ' +
      'Nếu bạn không yêu cầu, hãy bỏ qua thư này.',
  },
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderIdentityMail(input: {
  from: string;
  to: string;
  kind: IdentityMailKind;
  actionUrl: string;
}): MailMessage {
  const template = TEMPLATES[input.kind];
  const text = [
    template.intro,
    '',
    `${template.action}: ${input.actionUrl}`,
    '',
    template.expiry,
    '',
    'KANSO Relay',
  ].join('\n');
  const html = [
    `<p>${escapeHtml(template.intro)}</p>`,
    `<p><a href="${escapeHtml(input.actionUrl)}">` +
      `${escapeHtml(template.action)}</a></p>`,
    `<p>${escapeHtml(template.expiry)}</p>`,
    '<p>KANSO Relay</p>',
  ].join('\n');
  return {
    from: input.from,
    to: input.to,
    subject: template.subject,
    text,
    html,
  };
}

@Injectable()
export class SmtpMailAdapter {
  private readonly transport: SmtpTransport;
  private readonly from: string;

  constructor(config: SmtpConfig, transport?: SmtpTransport) {
    this.from = config.from;
    this.transport =
      transport ??
      (createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        // STARTTLS required when not implicit-TLS: credentials and
        // action URLs never cross the wire in plaintext.
        requireTLS: !config.secure,
        ...(config.user && config.password
          ? { auth: { user: config.user, pass: config.password } }
          : {}),
        // Bounded so a hung provider cannot stall the outbox worker
        // past its claim lease; retry/backoff lives in the outbox.
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      }) as Transporter);
  }

  async send(input: {
    to: string;
    kind: IdentityMailKind;
    actionUrl: string;
  }): Promise<void> {
    await this.transport.sendMail(
      renderIdentityMail({ from: this.from, ...input }),
    );
  }

  close(): void {
    this.transport.close?.();
  }
}
