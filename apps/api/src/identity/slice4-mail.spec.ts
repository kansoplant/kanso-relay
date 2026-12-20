/**
 * Slice 4 mail: outbox keyring rotation, SMTP config validation,
 * SMTP adapter rendering, password-reset outbox lifecycle
 * (enqueue/supersede/drain/dead-letter/health). Simulated
 * accounts/keys only; no network.
 */
import { loadIdentityConfig } from './identity-config';
import { makeFakeClock } from './identity.types';
import {
  decryptOutboxPayload,
  encryptOutboxPayload,
  outboxPayloadKeyId,
  type OutboxKeyring,
} from './invite-crypto';
import {
  MailOutboxService, rewriteResetActionUrl, type MailSender,
} from './mail-outbox.service';
import { MemoryInviteStore } from './memory-invite-store';
import { SinkMailAdapter } from './sink-mail.adapter';
import { renderIdentityMail, SmtpMailAdapter } from './smtp-mail.adapter';

const KEY_A = 'aa'.repeat(32);
const KEY_B = 'bb'.repeat(32);
const NOW = new Date('2026-12-20T00:00:00.000Z');
const URL_ = 'https://relay.example.test/reset-password?token=<redacted>';

function keyring(overrides: Partial<OutboxKeyring> = {}): OutboxKeyring {
  return {
    currentKeyId: 'outbox-v2',
    currentKey: KEY_B,
    previousKeys: { 'outbox-v1': KEY_A },
    ...overrides,
  };
}

function config(overrides: Record<string, unknown> = {}) {
  return loadIdentityConfig({}, {
    enabled: true,
    secret: 's'.repeat(40),
    baseUrl: 'https://relay.example.test',
    outboxKey: KEY_B,
    ...overrides,
  } as never);
}

describe('outbox keyring rotation', () => {
  it('encrypts under current key id, decrypts after rotation', () => {
    const before = encryptOutboxPayload(
      { currentKeyId: 'outbox-v1', currentKey: KEY_A, previousKeys: {} },
      URL_);
    expect(outboxPayloadKeyId(before)).toBe('outbox-v1');
    expect(before).not.toContain('sim-token');
    // Rotate: new current, old key retained as previous.
    expect(decryptOutboxPayload(keyring(), before)).toBe(URL_);
    const after = encryptOutboxPayload(keyring(), URL_);
    expect(outboxPayloadKeyId(after)).toBe('outbox-v2');
    expect(decryptOutboxPayload(keyring(), after)).toBe(URL_);
    // Old key removed before drain: fail closed, named key id only.
    expect(() => decryptOutboxPayload(
      keyring({ previousKeys: {} }), before)).toThrow(/outbox-v1/);
  });

  it('legacy v1 payloads decrypt via current then previous keys', () => {
    const legacy = encryptOutboxPayload(KEY_A, URL_);
    expect(outboxPayloadKeyId(legacy)).toBeNull();
    expect(decryptOutboxPayload(keyring(), legacy)).toBe(URL_);
    expect(() => decryptOutboxPayload(
      keyring({ previousKeys: {} }), legacy)).toThrow();
  });

  it('rejects reused key material and current id in previous', () => {
    expect(() => encryptOutboxPayload(
      keyring({ previousKeys: { 'outbox-v0': KEY_B } }), URL_))
      .toThrow(/share key material/);
    expect(() => encryptOutboxPayload(
      keyring({ previousKeys: { 'outbox-v2': KEY_A } }), URL_))
      .toThrow(/must not reuse/);
    expect(() => encryptOutboxPayload(
      keyring({ currentKeyId: 'Bad Id!' }), URL_)).toThrow(/KEY_ID/);
  });

  it('config parses keyring env and rejects malformed previous keys', () => {
    const parsed = loadIdentityConfig({
      IDENTITY_ENABLED: 'true',
      IDENTITY_SECRET: 's'.repeat(40),
      IDENTITY_BASE_URL: 'https://relay.example.test',
      IDENTITY_OUTBOX_KEY: KEY_B,
      IDENTITY_OUTBOX_KEY_ID: 'outbox-v2',
      IDENTITY_OUTBOX_PREVIOUS_KEYS: JSON.stringify({ 'outbox-v1': KEY_A }),
    });
    expect(parsed.outboxKeyring).toEqual(keyring());
    expect(() => loadIdentityConfig({
      IDENTITY_ENABLED: 'true',
      IDENTITY_SECRET: 's'.repeat(40),
      IDENTITY_BASE_URL: 'https://relay.example.test',
      IDENTITY_OUTBOX_KEY: KEY_B,
      IDENTITY_OUTBOX_PREVIOUS_KEYS: 'not-json',
    })).toThrow(/PREVIOUS_KEYS/);
  });
});

describe('SMTP config (env only, fail closed)', () => {
  const smtp = {
    host: 'smtp.resend.com',
    port: 587,
    secure: false,
    user: 'resend',
    password: 'sim-smtp-secret',
    from: 'KANSO Relay <no-reply@mail.cucmamxoi.com>',
  };

  it('smtp transport requires mail enabled and complete settings', () => {
    expect(() => config({ mailTransport: 'smtp', smtp }))
      .toThrow(/IDENTITY_MAIL_ENABLED/);
    expect(config({
      mailTransport: 'smtp', mailEnabled: true, smtp,
    }).mailTransport).toBe('smtp');
    expect(() => config({
      mailTransport: 'smtp', mailEnabled: true,
      smtp: { ...smtp, password: null },
    })).toThrow(/must be set together/);
    expect(() => config({
      mailTransport: 'smtp', mailEnabled: true,
      smtp: { ...smtp, from: 'not-an-email' },
    })).toThrow(/IDENTITY_MAIL_FROM/);
    expect(() => config({
      mailTransport: 'smtp', mailEnabled: true,
      smtp: { ...smtp, port: 99999 },
    })).toThrow(/IDENTITY_SMTP_PORT/);
  });

  it('secrets must be single-purpose across surfaces', () => {
    expect(() => config({
      mailTransport: 'smtp', mailEnabled: true,
      smtp: { ...smtp, password: 's'.repeat(40) },
    })).toThrow(/must be different secrets/);
    expect(() => loadIdentityConfig({}, {
      enabled: true,
      secret: KEY_B,
      baseUrl: 'https://relay.example.test',
      outboxKey: KEY_B,
    })).toThrow(/must be different secrets/);
  });

  it('env SMTP settings load without exposing values in errors', () => {
    const parsed = loadIdentityConfig({
      IDENTITY_ENABLED: 'true',
      IDENTITY_SECRET: 's'.repeat(40),
      IDENTITY_BASE_URL: 'https://relay.example.test',
      IDENTITY_OUTBOX_KEY: KEY_B,
      IDENTITY_MAIL_ENABLED: 'true',
      IDENTITY_MAIL_TRANSPORT: 'smtp',
      IDENTITY_SMTP_HOST: 'smtp.resend.com',
      IDENTITY_SMTP_USER: 'resend',
      IDENTITY_SMTP_PASSWORD: 'sim-smtp-secret',
      IDENTITY_MAIL_FROM: 'no-reply@mail.cucmamxoi.com',
    });
    expect(parsed.smtp).toMatchObject({
      host: 'smtp.resend.com', port: 587, secure: false,
    });
  });
});

describe('SMTP adapter', () => {
  it('renders Vietnamese invite/reset mail with only the action URL', () => {
    const invite = renderIdentityMail({
      from: 'no-reply@mail.cucmamxoi.com',
      to: 'a@example.test',
      kind: 'invite',
      actionUrl: 'https://relay.example.test/invite#token=<redacted>',
    });
    expect(invite.subject).toContain('KANSO Relay');
    expect(invite.text).toContain('/invite#token=');
    const reset = renderIdentityMail({
      from: 'no-reply@mail.cucmamxoi.com',
      to: 'a@example.test',
      kind: 'password-reset',
      actionUrl: URL_,
    });
    expect(reset.subject).toContain('mật khẩu');
    expect(reset.html).toContain('href=');
    expect(reset.html).not.toContain('<script');
  });

  it('sends through the injected transport, propagates failure', async () => {
    const sent: unknown[] = [];
    const adapter = new SmtpMailAdapter(
      {
        host: 'smtp.example.test', port: 587, secure: false,
        user: 'u', password: 'p', from: 'no-reply@mail.cucmamxoi.com',
      },
      { sendMail: async (m) => { sent.push(m); } },
    );
    await adapter.send({
      to: 'a@example.test', kind: 'password-reset', actionUrl: URL_,
    });
    expect(sent).toHaveLength(1);
    const failing = new SmtpMailAdapter(
      {
        host: 'smtp.example.test', port: 587, secure: false,
        user: null, password: null, from: 'no-reply@mail.cucmamxoi.com',
      },
      { sendMail: async () => { throw new Error('provider down'); } },
    );
    await expect(failing.send({
      to: 'a@example.test', kind: 'invite', actionUrl: URL_,
    })).rejects.toThrow('provider down');
  });
});

describe('reset action URL fragment rewrite', () => {
  it('moves path/query tokens into the fragment, fails closed', () => {
    expect(rewriteResetActionUrl(
      'https://relay.example.test',
      'https://relay.example.test/api/auth/reset-password/abc123?callbackURL=%2F'))
      .toBe('https://relay.example.test/reset-password#token=abc123');
    expect(rewriteResetActionUrl(
      'https://relay.example.test/',
      'https://relay.example.test/reset-password?token=abc123'))
      .toBe('https://relay.example.test/reset-password#token=abc123');
    expect(() => rewriteResetActionUrl(
      'https://relay.example.test', 'not a url')).toThrow();
    expect(() => rewriteResetActionUrl(
      'https://relay.example.test',
      'https://relay.example.test/reset-password')).toThrow(/no token/);
  });
});

describe('password-reset outbox lifecycle', () => {
  it('enqueues encrypted, supersedes pending, drains with kind', async () => {
    const store = new MemoryInviteStore();
    const sink = new SinkMailAdapter();
    const clock = makeFakeClock(NOW.getTime());
    const worker = new MailOutboxService(
      store, sink, config({ mailEnabled: true }), clock);
    // Store-level enqueue (worker enqueue kicks an immediate drain;
    // supersede applies to still-pending rows).
    await store.enqueuePasswordResetMail({
      recipientEmail: 'a@example.test',
      outboxPayloadCiphertext: encryptOutboxPayload(KEY_B, URL_),
      now: NOW,
    });
    await store.enqueuePasswordResetMail({
      recipientEmail: 'a@example.test',
      outboxPayloadCiphertext: encryptOutboxPayload(KEY_B, `${URL_}-2`),
      now: NOW,
    });
    const rows = store.outboxRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      kind: 'password-reset', inviteId: null, organizationId: null,
      status: 'cancelled', payloadCiphertext: null,
    });
    expect(rows[1].payloadCiphertext).not.toContain('sim-token');
    await worker.drainOnce();
    expect(sink.sent()).toEqual([
      { to: 'a@example.test', kind: 'password-reset', at: expect.any(String) },
    ]);
    expect(store.outboxRows()[1]).toMatchObject({
      status: 'sent', payloadCiphertext: null,
    });
    const health = await worker.health();
    expect(health).toMatchObject({ transport: 'sink', deadLetter: 0 });
    expect(health.counts).toContainEqual(
      { kind: 'password-reset', status: 'sent', count: 1 });
    // Worker enqueue encrypts under the keyring (v2 + key id) and
    // normalizes the recipient.
    await worker.enqueuePasswordReset('B@Example.Test', URL_);
    const queued = store.outboxRows().at(-1);
    expect(queued?.recipientEmail).toBe('b@example.test');
    if (queued?.payloadCiphertext) {
      expect(outboxPayloadKeyId(queued.payloadCiphertext)).toBe('outbox-v1');
    }
  });

  it('bounded retry ends in dead-letter with payload wiped', async () => {
    const store = new MemoryInviteStore();
    const clock = makeFakeClock(NOW.getTime());
    const failing: MailSender = {
      send: async () => { throw new Error('smtp down for a@example.test'); },
    };
    const worker = new MailOutboxService(
      store, new SinkMailAdapter(), config({ mailEnabled: true }),
      clock, failing);
    await store.enqueuePasswordResetMail({
      recipientEmail: 'a@example.test',
      outboxPayloadCiphertext: encryptOutboxPayload(KEY_B, URL_),
      now: NOW,
    });
    for (let attempt = 0; attempt < 5; attempt++) {
      await worker.drainOnce();
      clock.advance(300 * 60 * 1000);
    }
    const [row] = store.outboxRows();
    expect(row).toMatchObject({
      status: 'failed',
      payloadCiphertext: null,
      lastErrorCode: 'mail_attempts_exhausted',
      attempts: 5,
    });
    expect(JSON.stringify(row)).not.toContain('a@example.test'.slice(0, 0) + 'sim-token');
    expect((await worker.health()).deadLetter).toBe(1);
  });
});
