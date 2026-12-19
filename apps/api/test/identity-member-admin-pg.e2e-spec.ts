/**
 * PostgreSQL integration (Slice 3): migration down/up, grant
 * create/revoke concurrency, role/lock last-Owner protection,
 * cross-tenant IDOR, picker tenant isolation, audit rows.
 * Simulated accounts only; scratch PostgreSQL (test-db.ts).
 * Run: pnpm --filter @kanso-relay/api test:e2e identity-member-admin-pg
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import express, { json, urlencoded } from 'express';
import type { DataSource } from 'typeorm';
import {
  IDENTITY_PROVIDER, type IdentityProvider,
} from '../src/identity/identity-provider';
import { IdentityModule } from '../src/identity/identity.module';
import { DEFAULT_ORGANIZATION_ID } from '../src/identity/identity.types';
import { PgMemberAdminStore } from '../src/identity/pg-member-admin-store';
import {
  HEADERS, ORIGIN, cookieJar, createMockOAuth, generateTotp,
} from './identity-harness';
import {
  TEST_ENTITIES, dropTestDb, resetTestDb, testDbOptions,
} from './test-db';

jest.setTimeout(120000);
const ORG_B = '00000000-0000-4000-8000-000000000002';
type Json = Record<string, never>;

describe('identity member admin (PostgreSQL)', () => {
  let ds: DataSource;
  let base: string;
  let closeApp: () => Promise<void>;
  let provider: IdentityProvider;
  let ownerCookie: string;
  let adminCookie: string;
  let ownerId: string;
  let owner2Id: string;
  let adminId: string;
  let ownerBId: string;
  let monitorId: string;
  let partId: string;
  let raceId: string;
  let threadA: string;
  let foreignThread: string;
  const savedDatabaseUrl = process.env.DATABASE_URL;

  const req = async (method: string, path: string,
    options: { cookie?: string; body?: unknown } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...HEADERS,
        ...(options.cookie ? { cookie: options.cookie } : {}) },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const body = (await res.json().catch(() => ({}))) as Json & {
      error?: { details?: { identityCode?: string } };
    };
    return { status: res.status, body, res };
  };
  const code = (r: { body: { error?: { details?: { identityCode?: string } } } }) =>
    r.body.error?.details?.identityCode;
  const expiry = () => new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  const signInCookie = async (email: string, password: string) => {
    const res = await req('POST', '/api/auth/sign-in/email', {
      body: { email, password },
    });
    expect(res.status).toBe(200);
    return cookieJar(res.res);
  };
  const sessionAudits = async (userId: string) => ds.query(
    `SELECT action, metadata, created_at FROM audit_logs
      WHERE target_id = $1
        AND action IN ('identity.member_sessions_revoke_requested',
                       'identity.member_sessions_revoked')
      ORDER BY created_at`, [userId]) as Promise<Array<{
        action: string;
        metadata: { intentId?: string; revokedCount?: number };
        created_at: string;
      }>>;

  const managerCookie = async (email: string, password: string) => {
    let res = await fetch(`${base}/api/auth/sign-in/email`, {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ email, password }),
    });
    const cookie = cookieJar(res);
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
    // Step-up rotates the session: keep only the newest cookie
    // per name, or the revoked first token shadows the live one.
    const jar = new Map<string, string>();
    for (const part of `${cookie}; ${cookieJar(res)}`.split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name) jar.set(name, rest.join('='));
    }
    return [...jar].map(([n, v]) => `${n}=${v}`).join('; ');
  };

  const seedMember = async (email: string, password: string,
    role: string, orgId: string) => {
    const { userId } = await provider.createInvitedUser({
      email, displayName: 'Sim User', password,
    });
    await ds.query(
      `INSERT INTO organization_members (organization_id, user_id, role, status)
       VALUES ($1, $2, $3, 'active')`, [orgId, userId, role]);
    return userId;
  };

  const seedThread = async (orgId: string, handle: string, kind = 'dm') => {
    const mkAgent = async (h: string) => (await ds.query(
      `INSERT INTO agents (handle, display_name, tenant_id)
       VALUES ($1, $2, $3) RETURNING id`, [h, h, orgId]))[0].id as string;
    const a = await mkAgent(handle);
    const b = await mkAgent(`${handle}-peer`);
    const [lo, hi] = [a, b].sort();
    const thread = await ds.query(
      kind === 'dm'
        ? `INSERT INTO threads (tenant_id, kind, dm_agent_a_id, dm_agent_b_id)
           VALUES ($1, $2, $3, $4) RETURNING id`
        : `INSERT INTO threads (tenant_id, kind) VALUES ($1, $2) RETURNING id`,
      kind === 'dm' ? [orgId, kind, lo, hi] : [orgId, kind]);
    await ds.query(
      `INSERT INTO thread_members (thread_id, agent_id) VALUES ($1, $2), ($1, $3)`,
      [thread[0].id, a, b]);
    return String(thread[0].id);
  };

  beforeAll(async () => {
    ds = await resetTestDb();
    // Slice 3 migration down/up before any data exists.
    await ds.undoLastMigration();
    const gone = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'human_thread_grants' AND column_name = 'reason'`);
    expect(gone).toHaveLength(0);
    await ds.runMigrations();
    const back = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'human_thread_grants'
          AND column_name IN ('reason', 'revoked_by_user_id')`);
    expect(back).toHaveLength(2);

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
          mailSender: { async send() { /* sink */ } },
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
    expressApp.use((req: express.Request, res: express.Response,
      next: express.NextFunction) => {
      if (req.path.startsWith('/api/auth/')) return next();
      return jsonParser(req, res, (err?: unknown) =>
        err ? next(err) : urlParser(req, res, next));
    });
    await nest.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(nest.getHttpServer().address() as { port: number }).port}`;
    provider = nest.get<IdentityProvider>(IDENTITY_PROVIDER);
    closeApp = async () => { await nest.close(); };

    ownerId = await seedMember('owner@example.test', 'OwnerPass123!',
      'owner', DEFAULT_ORGANIZATION_ID);
    owner2Id = await seedMember('owner2@example.test', 'Owner2Pass123!',
      'owner', DEFAULT_ORGANIZATION_ID);
    adminId = await seedMember('admin@example.test', 'AdminPass123!',
      'admin', DEFAULT_ORGANIZATION_ID);
    monitorId = await seedMember('mon@example.test', 'MonPass123!',
      'monitor', DEFAULT_ORGANIZATION_ID);
    partId = await seedMember('part@example.test', 'PartPass123!',
      'participant', DEFAULT_ORGANIZATION_ID);
    raceId = await seedMember('race@example.test', 'RacePass123!',
      'participant', DEFAULT_ORGANIZATION_ID);
    await ds.query(
      `INSERT INTO organizations (id, name, slug) VALUES ($1, 'Org B', 'org-b')`,
      [ORG_B]);
    ownerBId = await seedMember('owner-b@example.test', 'OwnerBPass123!',
      'owner', ORG_B);
    threadA = await seedThread(DEFAULT_ORGANIZATION_ID, 'sim-hanah');
    await seedThread(DEFAULT_ORGANIZATION_ID, 'sim-komorebi', 'group');
    foreignThread = await seedThread(ORG_B, 'sim-foreign');
    ownerCookie = await managerCookie('owner@example.test', 'OwnerPass123!');
    adminCookie = await managerCookie('admin@example.test', 'AdminPass123!');
  });

  afterAll(async () => {
    await closeApp();
    ((globalThis as unknown as Record<string, { close(): void }>).__mockOAuth)
      .close();
    await ds.destroy();
    await dropTestDb();
    if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedDatabaseUrl;
  });

  it('picker is tenant-isolated and searchable', async () => {
    const all = await req('GET', '/identity/threads', { cookie: ownerCookie });
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(2);
    const search = await req('GET', '/identity/threads?query=komorebi',
      { cookie: ownerCookie });
    expect(search.body.total).toBe(1);
    const foreign = await req('GET', '/identity/threads?query=foreign',
      { cookie: ownerCookie });
    expect(foreign.body.total).toBe(0);
    expect((await req('GET', '/identity/threads',
      { cookie: adminCookie })).status).toBe(403);
  });

  it('concurrent grant creates: one 201, one 409, one row + audit', async () => {
    const create = () => req('POST', `/identity/members/${monitorId}/grants`, {
      cookie: ownerCookie,
      body: { threadId: threadA, reason: 'Quan sát vận hành', expiresAt: expiry() },
    });
    const [a, b] = await Promise.all([create(), create()]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const rows = await ds.query(
      `SELECT * FROM human_thread_grants
        WHERE user_id = $1 AND revoked_at IS NULL`, [monitorId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).toBe('Quan sát vận hành');
    const audit = await ds.query(
      `SELECT * FROM audit_logs
        WHERE action = 'identity.thread_grant_created' AND target_id = $1`,
      [threadA]);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain('mon@example.test');
  });

  it('cross-tenant IDOR looks like missing; admin grant forbidden', async () => {
    const foreignMember = await req('GET',
      `/identity/members/${ownerBId}/grants`, { cookie: ownerCookie });
    expect(foreignMember.status).toBe(404);
    const foreignGrant = await req('POST',
      `/identity/members/${monitorId}/grants`, {
        cookie: ownerCookie,
        body: { threadId: foreignThread, reason: 'Quan sát vận hành', expiresAt: expiry() },
      });
    expect(foreignGrant.status).toBe(404);
    const byAdmin = await req('POST', `/identity/members/${partId}/grants`, {
      cookie: adminCookie,
      body: { threadId: threadA, reason: 'Quan sát vận hành', expiresAt: expiry() },
    });
    expect(byAdmin.status).toBe(403);
    expect(code(byAdmin)).toBe('grant_forbidden');
    const viewersForeign = await req('GET',
      `/identity/threads/${foreignThread}/viewers`, { cookie: ownerCookie });
    expect(viewersForeign.status).toBe(404);
  });

  it('last grant revoke acknowledgement + revoked_by recorded', async () => {
    const grants = await req('GET', `/identity/members/${monitorId}/grants`,
      { cookie: ownerCookie });
    const grantId = (grants.body.grants as Array<{ id: string }>)[0].id;
    const blocked = await req('DELETE',
      `/identity/members/${monitorId}/grants/${grantId}`,
      { cookie: ownerCookie, body: { reason: 'Hết nhu cầu quan sát' } });
    expect(blocked.status).toBe(409);
    expect(code(blocked)).toBe('last_grant_confirmation_required');
    const revoked = await req('DELETE',
      `/identity/members/${monitorId}/grants/${grantId}`, {
        cookie: ownerCookie,
        body: { reason: 'Hết nhu cầu quan sát', acknowledgeLastGrant: true },
      });
    expect(revoked.status).toBe(200);
    const rows = await ds.query(
      `SELECT revoked_at, revoked_by_user_id FROM human_thread_grants
        WHERE id = $1`, [grantId]);
    expect(rows[0].revoked_at).not.toBeNull();
    expect(rows[0].revoked_by_user_id).not.toBeNull();
  });

  it('explicit grant to another Owner allowed; self-grant forbidden',
    async () => {
      const created = await req('POST', `/identity/members/${owner2Id}/grants`, {
        cookie: ownerCookie,
        body: { threadId: threadA,
          reason: 'Chủ sở hữu theo dõi luồng người', expiresAt: expiry() },
      });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        userId: owner2Id, threadId: threadA, active: true,
      });
      const rows = await ds.query(
        `SELECT * FROM human_thread_grants
          WHERE user_id = $1 AND revoked_at IS NULL`, [owner2Id]);
      expect(rows).toHaveLength(1);
      const duplicate = await req('POST',
        `/identity/members/${owner2Id}/grants`, {
          cookie: ownerCookie,
          body: { threadId: threadA,
            reason: 'Chủ sở hữu theo dõi luồng người', expiresAt: expiry() },
        });
      expect(duplicate.status).toBe(409);
      expect(code(duplicate)).toBe('grant_already_active');
      const self = await req('POST', `/identity/members/${ownerId}/grants`, {
        cookie: ownerCookie,
        body: { threadId: threadA, reason: 'Tự cấp quyền xem',
          expiresAt: expiry() },
      });
      expect(self.status).toBe(403);
      expect(code(self)).toBe('grant_self_forbidden');
    });

  it('session revoke: intent audit precedes completion, paired by id',
    async () => {
      const cookie = await signInCookie('part@example.test', 'PartPass123!');
      const self = await req('POST',
        `/identity/members/${adminId}/sessions/revoke`,
        { cookie: adminCookie, body: {} });
      expect(self.status).toBe(403);
      const adminOnOwner = await req('POST',
        `/identity/members/${owner2Id}/sessions/revoke`,
        { cookie: adminCookie, body: {} });
      expect(adminOnOwner.status).toBe(403);
      expect(await sessionAudits(partId)).toHaveLength(0);

      const revoked = await req('POST',
        `/identity/members/${partId}/sessions/revoke`,
        { cookie: adminCookie, body: { reason: 'Thu hồi phiên cũ' } });
      expect(revoked.status).toBe(200);
      expect(Number(revoked.body.revokedSessions)).toBeGreaterThanOrEqual(1);
      expect((await req('GET', '/identity/me', { cookie })).status).toBe(401);
      const audits = await sessionAudits(partId);
      expect(audits.map((a) => a.action)).toEqual([
        'identity.member_sessions_revoke_requested',
        'identity.member_sessions_revoked',
      ]);
      expect(audits[0].metadata.intentId).toBeTruthy();
      expect(audits[1].metadata.intentId).toBe(audits[0].metadata.intentId);
      expect(audits[1].metadata.revokedCount)
        .toBe(Number(revoked.body.revokedSessions));
    });

  it('store ordering: intent exists before completion; both race orders',
    async () => {
      const store = new PgMemberAdminStore(ds);
      const owner = { organizationId: DEFAULT_ORGANIZATION_ID,
        userId: ownerId, role: 'owner' as const };
      const admin = { organizationId: DEFAULT_ORGANIZATION_ID,
        userId: adminId, role: 'admin' as const };
      // Intent wins the race: promotion after intent cannot strand
      // the completion audit.
      const { intentId } = await store.beginSessionRevoke({
        actor: admin, userId: raceId, reason: 'Đua thu hồi', now: new Date(),
      });
      let audits = await sessionAudits(raceId);
      expect(audits.map((a) => a.action))
        .toEqual(['identity.member_sessions_revoke_requested']);
      expect(audits[0].metadata.intentId).toBe(intentId);
      await store.changeRole({ actor: owner, userId: raceId, role: 'admin',
        reason: null, now: new Date() });
      await store.completeSessionRevoke({
        actor: admin, userId: raceId, intentId, revokedCount: 1,
        reason: 'Đua thu hồi', now: new Date(),
      });
      audits = await sessionAudits(raceId);
      expect(audits.map((a) => a.action)).toEqual([
        'identity.member_sessions_revoke_requested',
        'identity.member_sessions_revoked',
      ]);
      expect(audits[1].metadata.intentId).toBe(intentId);
      // Promotion wins: admin can no longer manage the target, so
      // begin rejects and writes no intent.
      await expect(store.beginSessionRevoke({
        actor: admin, userId: raceId, reason: 'Đua thu hồi', now: new Date(),
      })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await sessionAudits(raceId)).toHaveLength(2);
      await store.changeRole({ actor: owner, userId: raceId,
        role: 'participant', reason: null, now: new Date() });
    });

  it('intent audit failure revokes zero sessions', async () => {
    const cookie = await signInCookie('part@example.test', 'PartPass123!');
    const before = await sessionAudits(partId);
    await ds.query(`
      CREATE OR REPLACE FUNCTION fail_session_intent() RETURNS trigger AS $$
      BEGIN
        IF NEW.action = 'identity.member_sessions_revoke_requested' THEN
          RAISE EXCEPTION 'simulated audit failure';
        END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql`);
    await ds.query(`
      CREATE TRIGGER fail_session_intent_trigger
      BEFORE INSERT ON audit_logs
      FOR EACH ROW EXECUTE FUNCTION fail_session_intent()`);
    try {
      const res = await req('POST',
        `/identity/members/${partId}/sessions/revoke`,
        { cookie: adminCookie, body: { reason: 'Thu hồi phiên cũ' } });
      expect(res.status).toBe(500);
    } finally {
      await ds.query(
        'DROP TRIGGER IF EXISTS fail_session_intent_trigger ON audit_logs');
      await ds.query('DROP FUNCTION IF EXISTS fail_session_intent()');
    }
    expect((await req('GET', '/identity/me', { cookie })).status).toBe(200);
    expect(await sessionAudits(partId)).toHaveLength(before.length);
  });

  it('concurrent revoke vs promote: audit invariant either way', async () => {
    const cookie = await signInCookie('race@example.test', 'RacePass123!');
    const before = await sessionAudits(raceId);
    const [revoke, promote] = await Promise.all([
      req('POST', `/identity/members/${raceId}/sessions/revoke`,
        { cookie: adminCookie, body: { reason: 'Thu hồi phiên đua' } }),
      req('POST', `/identity/members/${raceId}/role`,
        { cookie: ownerCookie, body: { role: 'admin' } }),
    ]);
    expect(promote.status).toBe(200);
    const added = (await sessionAudits(raceId)).slice(before.length);
    if (revoke.status === 403) {
      expect(added).toHaveLength(0);
      expect((await req('GET', '/identity/me', { cookie })).status).toBe(200);
    } else {
      expect(revoke.status).toBe(200);
      expect(added.map((a) => a.action)).toEqual([
        'identity.member_sessions_revoke_requested',
        'identity.member_sessions_revoked',
      ]);
      expect(added[1].metadata.intentId).toBe(added[0].metadata.intentId);
      expect((await req('GET', '/identity/me', { cookie })).status).toBe(401);
    }
  });

  it('role/lock: monitor invariant, lock cascade, last owner safe', async () => {
    const toMonitor = await req('POST', `/identity/members/${partId}/role`, {
      cookie: ownerCookie, body: { role: 'monitor' },
    });
    expect(toMonitor.status).toBe(422);
    expect(code(toMonitor)).toBe('monitor_grant_required');

    const grant = await req('POST', `/identity/members/${partId}/grants`, {
      cookie: ownerCookie,
      body: { threadId: threadA, reason: 'Theo dõi vận hành', expiresAt: expiry() },
    });
    expect(grant.status).toBe(201);
    const [roleChange, lock] = await Promise.all([
      req('POST', `/identity/members/${partId}/role`, {
        cookie: ownerCookie, body: { role: 'monitor' },
      }),
      req('POST', `/identity/members/${partId}/lock`, {
        cookie: ownerCookie, body: {},
      }),
    ]);
    // Serialized: no 500/deadlock; lock always lands.
    expect([roleChange.status, lock.status]).not.toContain(500);
    expect(lock.status).toBe(200);
    const member = await ds.query(
      `SELECT role, status FROM organization_members WHERE user_id = $1`,
      [partId]);
    expect(member[0].status).toBe('locked');
    const active = await ds.query(
      `SELECT id FROM human_thread_grants
        WHERE user_id = $1 AND revoked_at IS NULL`, [partId]);
    expect(active).toHaveLength(0);

    const owners = await ds.query(
      `SELECT user_id FROM organization_members
        WHERE organization_id = $1 AND role = 'owner'`,
      [DEFAULT_ORGANIZATION_ID]);
    const lockOwner = await req('POST',
      `/identity/members/${owners[0].user_id}/lock`,
      { cookie: adminCookie, body: {} });
    expect(lockOwner.status).toBe(403);
    const audit = await ds.query(
      `SELECT action FROM audit_logs WHERE target_id = $1 ORDER BY created_at`,
      [partId]);
    expect(audit.map((r: { action: string }) => r.action))
      .toContain('identity.member_locked');
  });

  it('monitor invite without thread rejected on PG too', async () => {
    const res = await req('POST', '/identity/invites', {
      cookie: ownerCookie,
      body: { email: `mon-${randomUUID()}@example.test`, role: 'monitor' },
    });
    expect(res.status).toBe(422);
    expect(code(res)).toBe('monitor_grant_required');
  });
});
