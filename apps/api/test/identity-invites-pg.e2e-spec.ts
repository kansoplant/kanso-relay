/**
 * PostgreSQL integration (Slice 2): transactional outbox,
 * concurrent accept/create/accept-vs-revoke, cross-tenant
 * negatives incl. composite-FK rejection, password + Google
 * acceptance against real Better Auth tables, bounded mail
 * retry, migration down/up, audit/log scan.
 *
 * Requires the scratch PostgreSQL (test-db.ts); simulated
 * accounts only. Run: pnpm --filter @kanso-relay/api test:e2e
 * identity-invites-pg (CI provides PostgreSQL 16).
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import express, { json, urlencoded } from 'express';
import type { DataSource } from 'typeorm';
import {
  IDENTITY_PROVIDER,
  type IdentityProvider,
} from '../src/identity/identity-provider';
import { IdentityModule } from '../src/identity/identity.module';
import { DEFAULT_ORGANIZATION_ID } from '../src/identity/identity.types';
import { MailOutboxService } from '../src/identity/mail-outbox.service';
import { PgInviteStore } from '../src/identity/pg-invite-store';
import {
  HEADERS, ORIGIN, cookieJar, createMockOAuth, generateTotp,
} from './identity-harness';
import {
  TEST_ENTITIES, dropTestDb, resetTestDb, testDbOptions,
} from './test-db';

jest.setTimeout(120000);

const ORG_B = '00000000-0000-4000-8000-000000000002';
type Json = Record<string, never>;

describe('identity invites (PostgreSQL)', () => {
  let ds: DataSource;
  let base: string;
  let closeApp: () => Promise<void>;
  let provider: IdentityProvider;
  let mailOutbox: MailOutboxService;
  let ownerCookie: string;
  let ownerBCookie: string;
  let threadId: string;
  const sentMails: Array<{ to: string; actionUrl: string }> = [];
  let failMail = false;
  const logLines: string[] = [];
  const spies: jest.SpyInstance[] = [];
  const savedDatabaseUrl = process.env.DATABASE_URL;

  const req = async (
    method: string, path: string,
    options: { cookie?: string; body?: unknown } = {},
  ) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...HEADERS,
        ...(options.cookie ? { cookie: options.cookie } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const body = (await res.json().catch(() => ({}))) as Json & {
      error?: { details?: { identityCode?: string } };
    };
    return { status: res.status, body, res };
  };

  const tokenFor = async (email: string): Promise<string> => {
    for (let i = 0; i < 200; i++) {
      const mail = [...sentMails].reverse().find((m) => m.to === email);
      if (mail) {
        return decodeURIComponent(
          new URL(mail.actionUrl).hash.replace('#token=', ''));
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`no mail captured for ${email}`);
  };

  const managerCookie = async (email: string, password: string) => {
    let res = await fetch(`${base}/api/auth/sign-in/email`, {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ email, password }),
    });
    let cookie = cookieJar(res);
    const enable = await fetch(`${base}/api/auth/two-factor/enable`, {
      method: 'POST', headers: { ...HEADERS, cookie },
      body: JSON.stringify({ password }),
    });
    const enableBody = (await enable.json()) as { totpURI: string };
    const secret = new URL(enableBody.totpURI).searchParams.get('secret') as string;
    res = await fetch(`${base}/identity/step-up`, {
      method: 'POST', headers: { ...HEADERS, cookie },
      body: JSON.stringify({ code: generateTotp(secret) }),
    });
    cookie = cookieJar(res) || cookie;
    return cookie;
  };

  const seedMember = async (
    email: string, password: string, role: string, orgId: string,
  ) => {
    const { userId } = await provider.createInvitedUser({
      email, displayName: 'Sim User', password,
    });
    await ds.query(
      `INSERT INTO organization_members (organization_id, user_id, role, status)
       VALUES ($1, $2, $3, 'active')`,
      [orgId, userId, role],
    );
    return userId;
  };

  beforeAll(async () => {
    for (const method of ['log', 'info', 'warn', 'error'] as const) {
      spies.push(jest.spyOn(console, method).mockImplementation(
        (...args: unknown[]) => { logLines.push(args.map(String).join(' ')); },
      ));
    }
    ds = await resetTestDb();
    // Migration down/up for Slice 2 before any data exists.
    // Undo by name: later slices (Slice 3+) sit on top.
    const executed = (await ds.query(
      `SELECT name FROM migrations ORDER BY id DESC`,
    )) as Array<{ name: string }>;
    for (const { name } of executed) {
      await ds.undoLastMigration();
      if (name === 'IdentityM9Slice220261219120000') break;
    }
    const gone = await ds.query(
      `SELECT to_regclass('identity_mail_outbox') AS t`);
    expect(gone[0].t).toBeNull();
    await ds.runMigrations();
    const back = await ds.query(
      `SELECT to_regclass('identity_mail_outbox') AS t`);
    expect(back[0].t).not.toBeNull();

    const options = testDbOptions();
    process.env.DATABASE_URL =
      `postgres://${encodeURIComponent(options.username)}:` +
      `${encodeURIComponent(options.password)}@${options.host}:` +
      `${options.port}/${options.database}`;
    const mockOAuth = await createMockOAuth();
    (globalThis as Record<string, unknown>).__mockOAuth = mockOAuth;

    @Module({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres', ...options,
          entities: TEST_ENTITIES, synchronize: false,
        }),
        IdentityModule.register({
          config: {
            enabled: true,
            secret: 'test-identity-secret-at-least-32-chars-long',
            baseUrl: ORIGIN,
            trustedOrigins: [ORIGIN],
            oauthProviderId: 'mockgoogle',
            outboxKey: 'ab'.repeat(32),
          },
          databaseMode: 'postgres',
          mockOAuth: {
            providerId: 'mockgoogle',
            authorizationUrl: `${mockOAuth.base}/authorize`,
            tokenUrl: `${mockOAuth.base}/token`,
            userInfoUrl: `${mockOAuth.base}/userinfo`,
          },
          mailSender: {
            async send(input) {
              if (failMail) throw new Error('simulated smtp failure');
              sentMails.push({ to: input.to, actionUrl: input.actionUrl });
            },
          },
        }),
      ],
    })
    class TestAppModule {}

    const nest = await NestFactory.create(TestAppModule, {
      bodyParser: false, logger: false,
    });
    const expressApp = nest.getHttpAdapter().getInstance();
    expressApp.set('trust proxy', 1);
    const jsonParser = json({ limit: '1mb' });
    const urlParser = urlencoded({ extended: true, limit: '1mb' });
    expressApp.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (req.path.startsWith('/api/auth/')) return next();
      return jsonParser(req, res, (err?: unknown) =>
        err ? next(err) : urlParser(req, res, next));
    });
    await nest.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(nest.getHttpServer().address() as { port: number }).port}`;
    provider = nest.get<IdentityProvider>(IDENTITY_PROVIDER);
    mailOutbox = nest.get(MailOutboxService);
    closeApp = async () => { await nest.close(); };

    await seedMember('owner@example.test', 'OwnerPass123!', 'owner', DEFAULT_ORGANIZATION_ID);
    await ds.query(
      `INSERT INTO organizations (id, name, slug) VALUES ($1, 'Org B', 'org-b')`,
      [ORG_B],
    );
    await seedMember('owner-b@example.test', 'OwnerBPass123!', 'owner', ORG_B);
    threadId = randomUUID();
    await ds.query(
      `INSERT INTO threads (id, tenant_id, kind) VALUES ($1, $2, 'group')`,
      [threadId, DEFAULT_ORGANIZATION_ID],
    );
    ownerCookie = await managerCookie('owner@example.test', 'OwnerPass123!');
    ownerBCookie = await managerCookie('owner-b@example.test', 'OwnerBPass123!');
  });

  afterAll(async () => {
    await closeApp();
    ((globalThis as unknown as Record<string, { close(): void }>).__mockOAuth).close();
    await ds.destroy();
    await dropTestDb();
    if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedDatabaseUrl;
    for (const spy of spies) spy.mockRestore();
  });

  it('create invite: tx rows, hash-only, outbox sent + wiped, audit clean', async () => {
    const created = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: {
        email: 'pg-new@example.test', role: 'participant',
        threadIds: [threadId],
      },
    });
    expect(created.status).toBe(201);
    const token = await tokenFor('pg-new@example.test');
    const invites = await ds.query(
      `SELECT * FROM human_invites WHERE email = 'pg-new@example.test'`);
    expect(invites).toHaveLength(1);
    expect(invites[0].token_hash).not.toContain(token);
    expect(JSON.stringify(invites)).not.toContain(token);
    // Poll: a kick/interval drain may already be in flight, in
    // which case drainOnce returns 0 before completeMail lands.
    let outbox: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 100; i++) {
      await mailOutbox.drainOnce();
      outbox = await ds.query(
        `SELECT * FROM identity_mail_outbox WHERE invite_id = $1`,
        [invites[0].id]);
      if (outbox[0].status === 'sent') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(outbox[0].status).toBe('sent');
    expect(outbox[0].payload_ciphertext).toBeNull();
    const audit = await ds.query(
      `SELECT * FROM audit_logs WHERE action = 'identity.invite_created'`);
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(JSON.stringify(audit)).not.toContain('pg-new@example.test');
  });

  it('concurrent password accepts: one wins, one membership/grant/user', async () => {
    const token = await tokenFor('pg-new@example.test');
    const accept = () => req('POST', '/identity/invites/accept/password', {
      body: { token, password: 'PgNewPass123!' },
    });
    const [a, b] = await Promise.all([accept(), accept()]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const users = await ds.query(
      `SELECT id FROM "user" WHERE email = 'pg-new@example.test'`);
    expect(users).toHaveLength(1);
    const members = await ds.query(
      `SELECT * FROM organization_members WHERE user_id = $1`, [users[0].id]);
    expect(members).toHaveLength(1);
    expect(members[0].role).toBe('participant');
    const grants = await ds.query(
      `SELECT * FROM human_thread_grants WHERE user_id = $1`, [users[0].id]);
    expect(grants).toHaveLength(1);
    const accounts = await ds.query(
      `SELECT * FROM account WHERE "userId" = $1 AND "providerId" = 'credential'`,
      [users[0].id]);
    expect(accounts).toHaveLength(1);
    expect(accounts[0].password).not.toContain('PgNewPass123!');
  });

  it('concurrent creates same email: one 201, one 409 pending', async () => {
    const create = () => req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'race@example.test', role: 'participant' },
    });
    const [a, b] = await Promise.all([create(), create()]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const rows = await ds.query(
      `SELECT id FROM human_invites
        WHERE email = 'race@example.test' AND status = 'pending'`);
    expect(rows).toHaveLength(1);
  });

  it('accept vs revoke race: exactly one transition wins', async () => {
    const token = await tokenFor('race@example.test');
    const invites = await ds.query(
      `SELECT id FROM human_invites WHERE email = 'race@example.test'`);
    const [accept, revoke] = await Promise.all([
      req('POST', '/identity/invites/accept/password', {
        body: { token, password: 'RacePass123!' },
      }),
      req('DELETE', `/identity/invites/${invites[0].id}`, {
        cookie: ownerCookie,
      }),
    ]);
    const statuses = [accept.status, revoke.status].sort();
    expect(statuses[0]).toBe(200);
    expect(statuses[1]).toBe(409);
    const final = await ds.query(
      `SELECT status FROM human_invites WHERE id = $1`, [invites[0].id]);
    expect(['accepted', 'revoked']).toContain(final[0].status);
  });

  it('cross-tenant negatives incl composite FK rejection', async () => {
    const invites = await ds.query(
      `SELECT id FROM human_invites WHERE organization_id = $1 LIMIT 1`,
      [DEFAULT_ORGANIZATION_ID]);
    expect((await req('GET', `/identity/invites/${invites[0].id}`, {
      cookie: ownerBCookie,
    })).status).toBe(404);
    const foreignGrant = await req('POST', '/identity/invites', {
      cookie: ownerBCookie,
      body: {
        email: 'xb@example.test', role: 'monitor', threadIds: [threadId],
      },
    });
    expect(foreignGrant.status).toBe(404);
    expect(foreignGrant.body.error?.details?.identityCode)
      .toBe('thread_not_found');
    await expect(ds.query(
      `INSERT INTO human_invite_grants (invite_id, organization_id, thread_id)
       VALUES ($1, $2, $3)`,
      [invites[0].id, ORG_B, threadId],
    )).rejects.toThrow();
    await expect(ds.query(
      `INSERT INTO identity_mail_outbox
         (organization_id, invite_id, recipient_email, next_attempt_at)
       VALUES ($1, $2, 'xb@example.test', now())`,
      [ORG_B, invites[0].id],
    )).rejects.toThrow();
    const membersB = await req('GET', '/identity/members', {
      cookie: ownerBCookie,
    });
    const listB = membersB.body.members as unknown as
      Array<{ email: string; isSelf: boolean }>;
    expect(listB.map((m) => m.email)).toEqual(['owner-b@example.test']);
    expect(membersB.body.currentRole).toBe('owner');
    expect(listB[0].isSelf).toBe(true);
  });

  it('Google accept on PostgreSQL: binding, exact email, one-time', async () => {
    const created = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'pg-goog@example.test', role: 'participant' },
    });
    expect(created.status).toBe(201);
    const token = await tokenFor('pg-goog@example.test');
    const start = await req('POST', '/identity/invites/accept/google/start', {
      body: { token },
    });
    expect(start.status).toBe(200);
    const bindingCookie = cookieJar(start.res);
    const mockOAuth = (globalThis as unknown as Record<string, {
      setEmail(email: string): void;
    }>).__mockOAuth;
    mockOAuth.setEmail('pg-goog@example.test');
    let res = await fetch(`${base}/api/auth/sign-in/social`, {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ provider: 'mockgoogle', callbackURL: '/' }),
    });
    const social = (await res.json()) as { url: string };
    const stateCookie = cookieJar(res);
    res = await fetch(social.url, { redirect: 'manual' });
    const callback = new URL(res.headers.get('location') as string);
    res = await fetch(`${base}${callback.pathname}${callback.search}`, {
      headers: { ...HEADERS, cookie: stateCookie }, redirect: 'manual',
    });
    const sessionCookie = cookieJar(res);
    expect(sessionCookie).toContain('session_token');
    const complete = await req('POST', '/identity/invites/accept/google/complete', {
      cookie: `${sessionCookie}; ${bindingCookie}`, body: {},
    });
    expect(complete.status).toBe(200);
    expect(complete.body).toMatchObject({ accepted: true, role: 'participant' });
    const replay = await req('POST', '/identity/invites/accept/google/complete', {
      cookie: `${sessionCookie}; ${bindingCookie}`, body: {},
    });
    expect(replay.status).toBe(410);
    const members = await ds.query(
      `SELECT m.role FROM organization_members m
         JOIN "user" u ON u.id = m.user_id
        WHERE u.email = 'pg-goog@example.test'`);
    expect(members).toEqual([{ role: 'participant' }]);
  });

  it('mail retry: failure visible, backoff, then sent + wiped', async () => {
    failMail = true;
    const created = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'retry@example.test', role: 'participant' },
    });
    expect(created.status).toBe(201);
    const inviteId = created.body.id as unknown as string;
    for (let i = 0; i < 100; i++) {
      const rows = await ds.query(
        `SELECT attempts, status FROM identity_mail_outbox WHERE invite_id = $1`,
        [inviteId]);
      if (rows[0].attempts >= 1 && rows[0].status === 'pending') break;
      await mailOutbox.drainOnce();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const failed = await ds.query(
      `SELECT * FROM identity_mail_outbox WHERE invite_id = $1`, [inviteId]);
    expect(failed[0].status).toBe('pending');
    expect(failed[0].attempts).toBeGreaterThanOrEqual(1);
    expect(failed[0].last_error_code).toBe('mail_send_failed');
    expect(failed[0].payload_ciphertext).not.toBeNull();
    const dto = await req('GET', `/identity/invites/${inviteId}`, {
      cookie: ownerCookie,
    });
    expect(dto.body).toMatchObject({ mailStatus: 'pending' });
    failMail = false;
    await ds.query(
      `UPDATE identity_mail_outbox SET next_attempt_at = now()
        WHERE invite_id = $1`, [inviteId]);
    // The 30s interval drain may be in flight (drainOnce then
    // returns 0); poll until this row is actually sent.
    let sent: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 100; i++) {
      await mailOutbox.drainOnce();
      sent = await ds.query(
        `SELECT * FROM identity_mail_outbox WHERE invite_id = $1`, [inviteId]);
      if (sent[0].status === 'sent') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(sent[0].status).toBe('sent');
    expect(sent[0].payload_ciphertext).toBeNull();
  });


  it('foreign-tenant read never expires another tenant invite', async () => {
    const created = await req('POST', '/identity/invites', {
      cookie: ownerBCookie,
      body: { email: 'xb-expire@example.test', role: 'participant' },
    });
    expect(created.status).toBe(201);
    const inviteId = created.body.id as unknown as string;
    await ds.query(
      `UPDATE human_invites SET expires_at = now() - interval '1 hour'
        WHERE id = $1`, [inviteId]);
    const auditBefore = await ds.query(
      `SELECT count(*)::int AS n FROM audit_logs
        WHERE target_id = $1 AND action = 'identity.invite_expired'`,
      [inviteId]);
    // Owner A reads the foreign id: 404, and the row, its mail
    // and its audit trail must be untouched.
    expect((await req('GET', `/identity/invites/${inviteId}`, {
      cookie: ownerCookie,
    })).status).toBe(404);
    const rows = await ds.query(
      `SELECT status FROM human_invites WHERE id = $1`, [inviteId]);
    expect(rows[0].status).toBe('pending');
    const mail = await ds.query(
      `SELECT status FROM identity_mail_outbox WHERE invite_id = $1`,
      [inviteId]);
    expect(mail[0].status).not.toBe('cancelled');
    const auditAfter = await ds.query(
      `SELECT count(*)::int AS n FROM audit_logs
        WHERE target_id = $1 AND action = 'identity.invite_expired'`,
      [inviteId]);
    expect(auditAfter[0].n).toBe(auditBefore[0].n);
  });

  it('expired invite stays listed and resend issues a new invite', async () => {
    const created = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'expired@example.test', role: 'participant' },
    });
    expect(created.status).toBe(201);
    const oldId = created.body.id as unknown as string;
    await ds.query(
      `UPDATE human_invites SET expires_at = now() - interval '1 hour'
        WHERE id = $1`, [oldId]);
    const listed = await req('GET', '/identity/invites?status=all', {
      cookie: ownerCookie,
    });
    const rows = listed.body.invites as unknown as
      Array<{ id: string; status: string }>;
    expect(rows.find((i) => i.id === oldId)?.status).toBe('expired');
    const resent = await req('POST', `/identity/invites/${oldId}/resend`, {
      cookie: ownerCookie,
    });
    expect(resent.status).toBe(200);
    expect(resent.body.id).not.toBe(oldId);
    expect(resent.body).toMatchObject({
      email: 'expired@example.test', role: 'participant',
      status: 'pending',
    });
    const old = await ds.query(
      `SELECT status FROM human_invites WHERE id = $1`, [oldId]);
    expect(old[0].status).toBe('expired');
  });

  it('boundary expiry: locked resend past expiresAt issues new invite', async () => {
    // Deterministic check/use boundary: row is still 'pending'
    // in the DB (preliminary read saw pending) but expires_at
    // has crossed before the locked resend mutation runs.
    // Recovery must create a NEW invite in the same
    // transaction, not return 410.
    const created = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'boundary@example.test', role: 'participant' },
    });
    expect(created.status).toBe(201);
    const oldId = created.body.id as unknown as string;
    await ds.query(
      `UPDATE human_invites SET expires_at = now() - interval '1 second'
        WHERE id = $1 AND status = 'pending'`, [oldId]);
    const owner = await ds.query(
      `SELECT user_id FROM organization_members
        WHERE organization_id = $1 AND role = 'owner' LIMIT 1`,
      [DEFAULT_ORGANIZATION_ID]);
    const store = new PgInviteStore(ds);
    const now = new Date();
    const resent = await store.resendInvite({
      organizationId: DEFAULT_ORGANIZATION_ID,
      inviteId: oldId,
      newTokenHash: 'boundary-token-hash',
      expiresAt: new Date(now.getTime() + 7 * 24 * 3600 * 1000),
      outboxPayloadCiphertext: 'boundary-cipher',
      actorUserId: String(owner[0].user_id), now,
    });
    expect(resent.invite.id).not.toBe(oldId);
    expect(resent.invite).toMatchObject({
      email: 'boundary@example.test', role: 'participant', status: 'pending',
    });
    expect(resent.grantThreadIds).toEqual([]);
    const old = await ds.query(
      `SELECT status FROM human_invites WHERE id = $1`, [oldId]);
    expect(old[0].status).toBe('expired');
    const mail = await ds.query(
      `SELECT status FROM identity_mail_outbox WHERE invite_id = $1`,
      [resent.invite.id]);
    expect(mail).toHaveLength(1);
  });

  it('Google complete vs resend race: no deadlock, one wins', async () => {
    const created = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: 'pg-race@example.test', role: 'participant' },
    });
    expect(created.status).toBe(201);
    const inviteId = created.body.id as unknown as string;
    const token = await tokenFor('pg-race@example.test');
    const start = await req('POST', '/identity/invites/accept/google/start', {
      body: { token },
    });
    expect(start.status).toBe(200);
    const bindingCookie = cookieJar(start.res);
    const mockOAuth = (globalThis as unknown as Record<string, {
      setEmail(email: string): void;
    }>).__mockOAuth;
    mockOAuth.setEmail('pg-race@example.test');
    let res = await fetch(`${base}/api/auth/sign-in/social`, {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ provider: 'mockgoogle', callbackURL: '/' }),
    });
    const social = (await res.json()) as { url: string };
    const stateCookie = cookieJar(res);
    res = await fetch(social.url, { redirect: 'manual' });
    const callback = new URL(res.headers.get('location') as string);
    res = await fetch(`${base}${callback.pathname}${callback.search}`, {
      headers: { ...HEADERS, cookie: stateCookie }, redirect: 'manual',
    });
    const sessionCookie = cookieJar(res);
    const [complete, resend] = await Promise.all([
      req('POST', '/identity/invites/accept/google/complete', {
        cookie: `${sessionCookie}; ${bindingCookie}`, body: {},
      }),
      req('POST', `/identity/invites/${inviteId}/resend`, {
        cookie: ownerCookie,
      }),
    ]);
    // Invite-first lock ordering: exactly one transition wins,
    // the loser gets a stable conflict/gone — never a 500
    // deadlock.
    expect([complete.status, resend.status].sort()[0]).toBe(200);
    expect([409, 410]).toContain([complete.status, resend.status].sort()[1]);
  });

  it('log scan: no token or invitee email in logs', async () => {
    const logs = logLines.join('\n');
    for (const mail of sentMails) {
      const token = decodeURIComponent(
        new URL(mail.actionUrl).hash.replace('#token=', ''));
      expect(logs).not.toContain(token);
      expect(logs).not.toContain(mail.to);
    }
    const audit = await ds.query(`SELECT * FROM audit_logs`);
    for (const mail of sentMails) {
      expect(JSON.stringify(audit)).not.toContain(mail.to);
    }
  });
});
