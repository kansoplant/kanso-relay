/**
 * Shared setup for the PostgreSQL member-admin suites (Slice 3):
 * scratch database (test-db.ts), real Nest app + IdentityModule,
 * simulated owner/admin/monitor/participant members and threads.
 * Each suite gets a fresh database and app, so suites must run
 * --runInBand (they share the scratch database name). Simulated
 * accounts only.
 */
import 'reflect-metadata';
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
import {
  HEADERS, ORIGIN, cookieJar, createMockOAuth,
} from './identity-harness';
import { GateBPgClient } from './gate-b-pg-helper';
import {
  TEST_ENTITIES, dropTestDb, resetTestDb, testDbOptions,
} from './test-db';

export const ORG_B = '00000000-0000-4000-8000-000000000002';
type Json = Record<string, never>;

export interface MemberAdminPgContext {
  ds: DataSource;
  ownerCookie: string;
  adminCookie: string;
  ownerId: string;
  owner2Id: string;
  adminId: string;
  ownerBId: string;
  monitorId: string;
  partId: string;
  raceId: string;
  threadA: string;
  foreignThread: string;
  req: (method: string, path: string,
    options?: { cookie?: string; body?: unknown }) => Promise<{
      status: number;
      body: Json & { error?: { details?: { identityCode?: string } } };
      res: Response;
    }>;
  /** Gate B race preparation: attempt + pre-confirm, fire later. */
  prepare: GateBPgClient['prepare'];
  barrier: GateBPgClient['barrier'];
  /** Second session for same manager (distinct Gate B binding). */
  secondSession: (email: string, password: string) => Promise<string>;
  code: (r: {
    body: { error?: { details?: { identityCode?: string } } };
  }) => string | undefined;
  expiry: () => string;
  signInCookie: (email: string, password: string) => Promise<string>;
  sessionAudits: (userId: string) => Promise<Array<{
    action: string;
    metadata: { intentId?: string; revokedCount?: number;
      originatorUserId?: string };
    created_at: string;
  }>>;
  close: () => Promise<void>;
}

export async function setupMemberAdminPg(
  options: { checkMigrations?: boolean } = {},
): Promise<MemberAdminPgContext> {
  const savedDatabaseUrl = process.env.DATABASE_URL;

  const ds = await resetTestDb();
  if (options.checkMigrations) {
    // Registration launchId idempotency (ADR-0048) + Step E
    // server gates (ADR-0046) + Mailbox fences (ADR-0044)
    // + Delivery admission/evidence
    // (ADR-0035) + Decision cards (ADR-0034) + Human chat
    // principal (ADR-0033) + Message dispositions (ADR-0031)
    // + Agent title + Slice 4 mail + reconcile + session-revoke
    // operations + Slice 3 migrations down/up before any data
    // exists (newest first; a new migration on top of
    // TEST_MIGRATIONS must add its undo step here, or every
    // expectation below shifts by one migration).
    await ds.undoLastMigration();
    const launchGone = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'delivery_registrations'
          AND column_name IN ('launch_id',
            'registration_request_hash')`);
    expect(launchGone).toHaveLength(0);
    await ds.undoLastMigration();
    const stepEGone = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE (table_name = 'delivery_attempts'
          AND column_name = 'disposition')
          OR (table_name = 'delivery_registrations'
          AND column_name = 'registration_generation')`);
    expect(stepEGone).toHaveLength(0);
    await ds.undoLastMigration();
    const mailboxGone = await ds.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_name = 'mailbox_fences'`);
    expect(mailboxGone).toHaveLength(0);
    await ds.undoLastMigration();
    const deliveryGone = await ds.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_name IN ('delivery_nodes',
          'delivery_registrations', 'delivery_route_ownership',
          'delivery_attempts', 'delivery_evidence_events')`);
    expect(deliveryGone).toHaveLength(0);
    await ds.undoLastMigration();
    const decisionGone = await ds.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_name IN ('decision_cards', 'decision_tombstones',
          'decision_idempotency')`);
    expect(decisionGone).toHaveLength(0);
    await ds.undoLastMigration();
    const principalGone = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'thread_members'
          AND column_name = 'principal_kind'`);
    expect(principalGone).toHaveLength(0);
    await ds.undoLastMigration();
    const dispositionsGone = await ds.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_name = 'message_dispositions'`);
    expect(dispositionsGone).toHaveLength(0);
    await ds.undoLastMigration();
    const titleGone = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'agents' AND column_name = 'title'`);
    expect(titleGone).toHaveLength(0);
    await ds.undoLastMigration();
    const shapeGone = await ds.query(
      `SELECT constraint_name FROM information_schema.table_constraints
        WHERE table_name = 'identity_mail_outbox'
          AND constraint_name = 'CK_identity_mail_outbox_shape'`);
    expect(shapeGone).toHaveLength(0);
    await ds.undoLastMigration();
    const hashesGone = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'identity_session_revoke_operations'
          AND column_name = 'session_id_hashes'`);
    expect(hashesGone).toHaveLength(0);
    await ds.undoLastMigration();
    const opsGone = await ds.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_name = 'identity_session_revoke_operations'`);
    expect(opsGone).toHaveLength(0);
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
    const opsBack = await ds.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_name = 'identity_session_revoke_operations'`);
    expect(opsBack).toHaveLength(1);
    const hashesBack = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'identity_session_revoke_operations'
          AND column_name = 'session_id_hashes'`);
    expect(hashesBack).toHaveLength(1);
    const shapeBack = await ds.query(
      `SELECT constraint_name FROM information_schema.table_constraints
        WHERE table_name = 'identity_mail_outbox'
          AND constraint_name = 'CK_identity_mail_outbox_shape'`);
    expect(shapeBack).toHaveLength(1);
    const titleBack = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'agents' AND column_name = 'title'`);
    expect(titleBack).toHaveLength(1);
    const dispositionsBack = await ds.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_name = 'message_dispositions'`);
    expect(dispositionsBack).toHaveLength(1);
    const principalBack = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'thread_members'
          AND column_name = 'principal_kind'`);
    expect(principalBack).toHaveLength(1);
    const decisionBack = await ds.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_name IN ('decision_cards', 'decision_tombstones',
          'decision_idempotency')`);
    expect(decisionBack).toHaveLength(3);
    const deliveryBack = await ds.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_name IN ('delivery_nodes',
          'delivery_registrations', 'delivery_route_ownership',
          'delivery_attempts', 'delivery_evidence_events')`);
    expect(deliveryBack).toHaveLength(5);
    const mailboxBack = await ds.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_name = 'mailbox_fences'`);
    expect(mailboxBack).toHaveLength(1);
    const stepEBack = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE (table_name = 'delivery_attempts'
          AND column_name = 'disposition')
          OR (table_name = 'delivery_registrations'
          AND column_name = 'registration_generation')`);
    expect(stepEBack).toHaveLength(2);
    const launchBack = await ds.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'delivery_registrations'
          AND column_name IN ('launch_id',
            'registration_request_hash')`);
    expect(launchBack).toHaveLength(2);
  }
  const dbOptions = testDbOptions();
  process.env.DATABASE_URL =
    `postgres://${encodeURIComponent(dbOptions.username)}:` +
    `${encodeURIComponent(dbOptions.password)}@${dbOptions.host}:` +
    `${dbOptions.port}/${dbOptions.database}`;
  const mockOAuth = await createMockOAuth();

  @Module({
    imports: [
      TypeOrmModule.forRoot({
        type: 'postgres', ...dbOptions,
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
  const base = `http://127.0.0.1:${(nest.getHttpServer().address() as { port: number }).port}`;
  const provider = nest.get<IdentityProvider>(IDENTITY_PROVIDER);
  const closeApp = async () => { await nest.close(); };

  const rawReq = async (method: string, path: string,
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
  const gateB = new GateBPgClient(rawReq);
  const req = gateB.req;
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
                       'identity.member_sessions_revoke_resumed',
                       'identity.member_sessions_revoked')
      ORDER BY created_at`, [userId]) as Promise<Array<{
        action: string;
        metadata: { intentId?: string; revokedCount?: number;
      originatorUserId?: string };
        created_at: string;
      }>>;

  const managerCookie = (email: string, password: string) =>
    gateB.managerCookie(base, email, password);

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

  const ownerId = await seedMember('owner@example.test', 'OwnerPass123!',
    'owner', DEFAULT_ORGANIZATION_ID);
  const owner2Id = await seedMember('owner2@example.test', 'Owner2Pass123!',
    'owner', DEFAULT_ORGANIZATION_ID);
  const adminId = await seedMember('admin@example.test', 'AdminPass123!',
    'admin', DEFAULT_ORGANIZATION_ID);
  const monitorId = await seedMember('mon@example.test', 'MonPass123!',
    'monitor', DEFAULT_ORGANIZATION_ID);
  const partId = await seedMember('part@example.test', 'PartPass123!',
    'participant', DEFAULT_ORGANIZATION_ID);
  const raceId = await seedMember('race@example.test', 'RacePass123!',
    'participant', DEFAULT_ORGANIZATION_ID);
  await ds.query(
    `INSERT INTO organizations (id, name, slug) VALUES ($1, 'Org B', 'org-b')`,
    [ORG_B]);
  const ownerBId = await seedMember('owner-b@example.test', 'OwnerBPass123!',
    'owner', ORG_B);
  const threadA = await seedThread(DEFAULT_ORGANIZATION_ID, 'sim-hanah');
  await seedThread(DEFAULT_ORGANIZATION_ID, 'sim-komorebi', 'group');
  const foreignThread = await seedThread(ORG_B, 'sim-foreign');
  const ownerCookie = await managerCookie('owner@example.test', 'OwnerPass123!');
  const adminCookie = await managerCookie('admin@example.test', 'AdminPass123!');

  const close = async (): Promise<void> => {
    await closeApp();
    mockOAuth.close();
    await ds.destroy();
    await dropTestDb();
    if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedDatabaseUrl;
  };

  return {
    ds, ownerCookie, adminCookie, ownerId, owner2Id, adminId, ownerBId,
    monitorId, partId, raceId, threadA, foreignThread,
    req, code, expiry, signInCookie, sessionAudits, close,
    prepare: gateB.prepare.bind(gateB),
    barrier: gateB.barrier.bind(gateB),
    secondSession: (email: string, password: string) =>
      gateB.secondSession(base, email, password),
  };
}
