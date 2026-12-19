/**
 * Unit tests (Slice 2): invite crypto, DTO strictness, authority
 * matrix, rate limit + CSRF, mail outbox bounded retry with sink
 * and failing senders, memory-store state machine + concurrency.
 * Simulated accounts/keys only.
 */
import { loadIdentityConfig } from './identity-config';
import { DEFAULT_ORGANIZATION_ID, makeFakeClock } from './identity.types';
import {
  decryptOutboxPayload,
  encryptOutboxPayload,
  generateInviteToken,
  hashInviteToken,
  inviteActionUrl,
} from './invite-crypto';
import { canManageInviteRole, parseCreateInvite } from './invite.dto';
import { InviteRateLimiter, assertCsrfOrigin } from './invite-http';
import { MailOutboxService } from './mail-outbox.service';
import { MemoryInviteStore } from './memory-invite-store';
import { SinkMailAdapter } from './sink-mail.adapter';

const ORG = DEFAULT_ORGANIZATION_ID;
const KEY = 'ab'.repeat(32);
const NOW = new Date('2026-12-19T00:00:00.000Z');

function config() {
  return loadIdentityConfig({}, {
    enabled: true,
    secret: 'x'.repeat(40),
    baseUrl: 'https://relay.example.test',
    outboxKey: KEY,
  });
}

async function seedInvite(store: MemoryInviteStore, email = 'a@example.test') {
  const token = generateInviteToken();
  const meta = await store.createInvite({
    organizationId: ORG, email, role: 'participant',
    tokenHash: hashInviteToken(token), invitedByUserId: 'owner-1',
    expiresAt: new Date(NOW.getTime() + 7 * 24 * 3600 * 1000),
    grantThreadIds: [], grantExpiresAt: null,
    outboxPayloadCiphertext: encryptOutboxPayload(
      KEY, inviteActionUrl('https://relay.example.test', token)),
    now: NOW,
  });
  return { token, meta };
}

describe('invite crypto', () => {
  it('hash-only token, fragment URL, encrypted outbox payload', () => {
    const token = generateInviteToken();
    expect(hashInviteToken(token)).not.toContain(token);
    const url = inviteActionUrl('https://relay.example.test', token);
    expect(url).toContain('#token=');
    expect(new URL(url).search).toBe('');
    const payload = encryptOutboxPayload(KEY, url);
    expect(payload).not.toContain(token);
    expect(decryptOutboxPayload(KEY, payload)).toBe(url);
    expect(() => decryptOutboxPayload('cd'.repeat(32), payload)).toThrow();
    const tampered = payload.slice(0, -2) + 'zz';
    expect(() => decryptOutboxPayload(KEY, tampered)).toThrow();
  });
});

describe('invite DTO + authority matrix', () => {
  it('rejects client owner, unknown fields, bad email/threads', () => {
    expect(() => parseCreateInvite(
      { email: 'a@example.test', role: 'owner' }, NOW))
      .toThrow(/may not invite/);
    expect(() => parseCreateInvite(
      { email: 'a@example.test', role: 'admin', organizationId: ORG }, NOW))
      .toThrow(/Unknown field/);
    expect(() => parseCreateInvite({ email: 'nope', role: 'admin' }, NOW))
      .toThrow(/email is invalid/);
    expect(() => parseCreateInvite(
      { email: 'a@example.test', role: 'monitor', threadIds: ['x'] }, NOW))
      .toThrow(/UUID/);
    const dto = parseCreateInvite(
      { email: '  A@Example.Test ', role: 'participant' }, NOW);
    expect(dto.email).toBe('a@example.test');
  });

  it('owner invites all, admin only participant/monitor', () => {
    expect(canManageInviteRole('owner', 'admin')).toBe(true);
    expect(canManageInviteRole('admin', 'admin')).toBe(false);
    expect(canManageInviteRole('admin', 'participant')).toBe(true);
    expect(canManageInviteRole('admin', 'monitor')).toBe(true);
    expect(canManageInviteRole('participant', 'monitor')).toBe(false);
    expect(canManageInviteRole('monitor', 'monitor')).toBe(false);
  });
});

describe('rate limit + CSRF origin', () => {
  it('fixed window 429 with retry-after, resets after window', () => {
    const clock = makeFakeClock(NOW.getTime());
    const limiter = new InviteRateLimiter(clock);
    limiter.check('k', 2, 60000);
    limiter.check('k', 2, 60000);
    expect(() => limiter.check('k', 2, 60000)).toThrow(/Too many/);
    clock.advance(60001);
    expect(() => limiter.check('k', 2, 60000)).not.toThrow();
  });

  it('trusted origin passes, foreign/missing proof rejected', () => {
    const trusted = ['https://relay.example.test'];
    expect(() => assertCsrfOrigin(
      { origin: 'https://relay.example.test' }, trusted, true)).not.toThrow();
    expect(() => assertCsrfOrigin(
      { origin: 'https://evil.example.test' }, trusted, true)).toThrow();
    expect(() => assertCsrfOrigin({}, trusted, true)).toThrow();
    expect(() => assertCsrfOrigin(
      { 'sec-fetch-site': 'same-origin' }, trusted, true)).not.toThrow();
    expect(() => assertCsrfOrigin({}, trusted, false)).not.toThrow();
    expect(() => assertCsrfOrigin(
      { origin: 'https://evil.example.test' }, trusted, false)).toThrow();
  });
});

describe('mail outbox worker', () => {
  it('sink delivery discards URL, wipes payload, status sent', async () => {
    const store = new MemoryInviteStore();
    const { token, meta } = await seedInvite(store);
    const sink = new SinkMailAdapter();
    const clock = makeFakeClock(NOW.getTime());
    const worker = new MailOutboxService(store, sink, config(), clock);
    expect(await worker.drainOnce()).toBe(1);
    expect(sink.sent()).toEqual([
      { to: 'a@example.test', kind: 'invite', at: expect.any(String) },
    ]);
    expect(JSON.stringify(sink.sent())).not.toContain(token);
    const row = store.outboxRows()[0];
    expect(row.status).toBe('sent');
    expect(row.payloadCiphertext).toBeNull();
    const after = await store.getInvite(ORG, meta.invite.id, NOW);
    expect(after?.mailStatus).toBe('sent');
  });

  it('bounded retry with backoff, terminal failed + audit, no leak', async () => {
    const store = new MemoryInviteStore();
    const { token } = await seedInvite(store);
    const clock = makeFakeClock(NOW.getTime());
    let calls = 0;
    const failing = {
      async send(): Promise<void> {
        calls += 1;
        throw new Error(`smtp refused for a@example.test ${token}`);
      },
    };
    const worker = new MailOutboxService(
      store, new SinkMailAdapter(), config(), clock, failing);
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await worker.drainOnce()).toBe(1);
      const row = store.outboxRows()[0];
      expect(row.attempts).toBe(attempt);
      if (attempt < 5) {
        expect(row.status).toBe('pending');
        expect(row.lastErrorCode).toBe('mail_send_failed');
        expect(row.payloadCiphertext).not.toBeNull();
        clock.advance(5 * 3600 * 1000); // past any backoff step
      }
    }
    const row = store.outboxRows()[0];
    expect(row.status).toBe('failed');
    expect(row.payloadCiphertext).toBeNull();
    expect(row.lastErrorCode).toBe('mail_attempts_exhausted');
    expect(calls).toBe(5);
    expect(await worker.drainOnce()).toBe(0); // bounded: no 6th try
    const audit = store.auditLog();
    expect(audit.some((a) => a.action === 'identity.invite_mail_failed')).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(JSON.stringify(audit)).not.toContain('a@example.test');
  });
});

describe('memory store state machine', () => {
  it('duplicate pending, resend rotates, revoke cancels grants+mail', async () => {
    const store = new MemoryInviteStore();
    const threadId = store.seedThread(ORG);
    const token = generateInviteToken();
    const meta = await store.createInvite({
      organizationId: ORG, email: 'b@example.test', role: 'monitor',
      tokenHash: hashInviteToken(token), invitedByUserId: 'owner-1',
      expiresAt: new Date(NOW.getTime() + 1000),
      grantThreadIds: [threadId], grantExpiresAt: null,
      outboxPayloadCiphertext: 'cipher', now: NOW,
    });
    await expect(seedInvite(store, 'b@example.test')).rejects.toThrow(/pending/);
    const rotated = generateInviteToken();
    const resent = await store.resendInvite({
      organizationId: ORG, inviteId: meta.invite.id,
      newTokenHash: hashInviteToken(rotated),
      expiresAt: new Date(NOW.getTime() + 7 * 24 * 3600 * 1000),
      outboxPayloadCiphertext: 'cipher2', actorUserId: 'owner-1', now: NOW,
    });
    expect(resent.invite.expiresAt.getTime())
      .toBe(NOW.getTime() + 7 * 24 * 3600 * 1000);
    expect(await store.findByTokenHash(hashInviteToken(token), NOW)).toBeNull();
    expect((await store.findByTokenHash(hashInviteToken(rotated), NOW))?.id)
      .toBe(meta.invite.id);
    expect(store.outboxRows().map((m) => m.status))
      .toEqual(['cancelled', 'pending']);
    const revoked = await store.revokeInvite({
      organizationId: ORG, inviteId: meta.invite.id,
      actorUserId: 'owner-1', now: NOW,
    });
    expect(revoked.invite.status).toBe('revoked');
    expect(revoked.grantThreadIds).toEqual([]);
    expect(store.outboxRows().every((m) => m.status === 'cancelled')).toBe(true);
    // Idempotent revoke; resend of revoked is a stable conflict.
    await expect(store.revokeInvite({
      organizationId: ORG, inviteId: meta.invite.id,
      actorUserId: 'owner-1', now: NOW,
    })).resolves.toMatchObject({ invite: { status: 'revoked' } });
    await expect(store.resendInvite({
      organizationId: ORG, inviteId: meta.invite.id,
      newTokenHash: hashInviteToken(generateInviteToken()),
      expiresAt: NOW, outboxPayloadCiphertext: 'x',
      actorUserId: 'owner-1', now: NOW,
    })).rejects.toThrow(/revoked/);
  });

  it('cross-tenant thread grant and invite id are 404', async () => {
    const store = new MemoryInviteStore();
    const otherOrg = '00000000-0000-4000-8000-000000000002';
    const foreignThread = store.seedThread(otherOrg);
    await expect(store.createInvite({
      organizationId: ORG, email: 'c@example.test', role: 'monitor',
      tokenHash: hashInviteToken(generateInviteToken()),
      invitedByUserId: 'owner-1', expiresAt: NOW,
      grantThreadIds: [foreignThread], grantExpiresAt: null,
      outboxPayloadCiphertext: 'cipher', now: NOW,
    })).rejects.toThrow(/Not found/);
    const { meta } = await seedInvite(store, 'd@example.test');
    expect(await store.getInvite(otherOrg, meta.invite.id, NOW)).toBeNull();
  });

  it('boundary expiry: resend after expiresAt issues a new invite', async () => {
    // Deterministic check/use boundary: the invite is pending
    // at preliminary-read time (NOW) but the locked resend
    // mutation runs after expiresAt. Recovery must create a
    // NEW invite, not fail 410.
    const store = new MemoryInviteStore();
    const threadId = store.seedThread(ORG);
    const meta = await store.createInvite({
      organizationId: ORG, email: 'boundary@example.test',
      role: 'participant', tokenHash: hashInviteToken(generateInviteToken()),
      invitedByUserId: 'owner-1',
      expiresAt: new Date(NOW.getTime() + 1000),
      grantThreadIds: [threadId], grantExpiresAt: null,
      outboxPayloadCiphertext: 'cipher', now: NOW,
    });
    expect((await store.getInvite(ORG, meta.invite.id, NOW))?.invite.status)
      .toBe('pending');
    const afterExpiry = new Date(NOW.getTime() + 2000);
    const resent = await store.resendInvite({
      organizationId: ORG, inviteId: meta.invite.id,
      newTokenHash: hashInviteToken(generateInviteToken()),
      expiresAt: new Date(afterExpiry.getTime() + 7 * 24 * 3600 * 1000),
      outboxPayloadCiphertext: 'cipher2', actorUserId: 'owner-1',
      now: afterExpiry,
    });
    expect(resent.invite.id).not.toBe(meta.invite.id);
    expect(resent.invite).toMatchObject({
      email: 'boundary@example.test', role: 'participant', status: 'pending',
    });
    expect(resent.grantThreadIds).toEqual([]); // grants not carried over
    expect((await store.getInvite(ORG, meta.invite.id, afterExpiry))
      ?.invite.status).toBe('expired');
  });

  it('expired monitor invite cannot resend; re-invite with picker', async () => {
    const store = new MemoryInviteStore();
    const threadId = store.seedThread(ORG);
    const meta = await store.createInvite({
      organizationId: ORG, email: 'mon-expired@example.test',
      role: 'monitor', tokenHash: hashInviteToken(generateInviteToken()),
      invitedByUserId: 'owner-1',
      expiresAt: new Date(NOW.getTime() + 1000),
      grantThreadIds: [threadId], grantExpiresAt: null,
      outboxPayloadCiphertext: 'cipher', now: NOW,
    });
    const afterExpiry = new Date(NOW.getTime() + 2000);
    await expect(store.resendInvite({
      organizationId: ORG, inviteId: meta.invite.id,
      newTokenHash: hashInviteToken(generateInviteToken()),
      expiresAt: new Date(afterExpiry.getTime() + 7 * 24 * 3600 * 1000),
      outboxPayloadCiphertext: 'cipher2', actorUserId: 'owner-1',
      now: afterExpiry,
    })).rejects.toThrow(/Re-invite this monitor/);
  });

  it('concurrent accepts: exactly one wins, grants activate once', async () => {
    const store = new MemoryInviteStore();
    const threadId = store.seedThread(ORG);
    const token = generateInviteToken();
    await store.createInvite({
      organizationId: ORG, email: 'e@example.test', role: 'participant',
      tokenHash: hashInviteToken(token), invitedByUserId: 'owner-1',
      expiresAt: new Date(NOW.getTime() + 86400000),
      grantThreadIds: [threadId], grantExpiresAt: null,
      outboxPayloadCiphertext: 'cipher', now: NOW,
    });
    const accept = (userId: string) => store.acceptPassword({
      tokenHash: hashInviteToken(token), expectedEmail: null, now: NOW,
      existingRole: async () => null,
      createUser: async () => ({ userId, created: true }),
    });
    const results = await Promise.allSettled([accept('u1'), accept('u2')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(store.activatedGrants).toHaveLength(1);
  });

  it('expiry transition cancels grants+mail and frees the email', async () => {
    const store = new MemoryInviteStore();
    const { meta } = await seedInvite(store, 'f@example.test');
    const later = new Date(NOW.getTime() + 8 * 24 * 3600 * 1000);
    const listed = await store.listInvites(ORG, null, later);
    expect(listed[0].invite.status).toBe('expired');
    expect(store.outboxRows()[0].status).toBe('cancelled');
    const again = await store.createInvite({
      organizationId: ORG, email: 'f@example.test', role: 'monitor',
      tokenHash: hashInviteToken(generateInviteToken()),
      invitedByUserId: 'owner-1',
      expiresAt: new Date(later.getTime() + 86400000),
      grantThreadIds: [], grantExpiresAt: null,
      outboxPayloadCiphertext: 'cipher', now: later,
    });
    expect(again.invite.id).not.toBe(meta.invite.id);
    expect(store.auditLog().some(
      (a) => a.action === 'identity.invite_expired')).toBe(true);
  });
});
