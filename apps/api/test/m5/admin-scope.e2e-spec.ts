/**
 * Admin thread scope end-to-end tests (M5, Worker E — ADR-0013) —
 * real HTTP via supertest, real AppModule, real PostgreSQL on the
 * scratch database `kanso_relay_test` (see `test-db.ts`; NEVER
 * `kanso_relay_dev`).
 *
 * Run: `pnpm --filter @kanso-relay/api test:e2e --runInBand`
 * (suites sharing one scratch DB must not run in parallel).
 * Requires a reachable PostgreSQL. All data is simulated; the master
 * key is generated fresh per run.
 *
 * Owner approval 2026-12-08 09:55: Relay Admin may monitor metadata
 * of ALL threads, delivery status and queues, without being a thread
 * member. Agent tokens stay membership-scoped.
 *
 * Seed (admin `muse-hanah` is a member of exactly one thread):
 * - DM hanah<->peter (admin IS a member — control)
 * - DM peter<->ethan (admin is NOT a member)
 * - Group peter+ethan+tony (admin is NOT a member)
 * One simulated message with a distinctive plaintext is sent into the
 * peter<->ethan DM, so the no-leak checks have real content to hunt
 * for. The plaintext must never appear in any response body.
 */
import '../test-env';
import { randomUUID } from 'node:crypto';
import { json } from 'express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Agent } from '../../src/database/entities/agent.entity';
import { AgentToken, TokenScope } from '../../src/database/entities/agent-token.entity';
import {
  agentTokenPrefix,
  generateAgentToken,
  hashAgentToken,
} from '../../src/auth/token.util';
import { RelayExceptionFilter } from '../../src/common/http-exception.filter';
import { AppModule } from '../../src/app.module';
import { dropTestDb, resetTestDb } from '../test-db';
import { restoreTestEnv } from '../test-env';

/** Distinctive simulated plaintext — must never appear in a response. */
const SECRET_TEXT = 'SIMULATED admin-scope leak-check alpha 7f3a9c';

describe('Admin thread scope (e2e, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let app: INestApplication;

  let adminToken: string;
  let peterToken: string;
  let ethanToken: string;
  let tonyToken: string;

  let dmHanahPeterId: string;
  let dmPeterEthanId: string;
  let groupId: string;
  let messageId: string;

  /** Insert an agent + one token directly (bootstrap, before any HTTP). */
  async function seedAgent(
    handle: string,
    displayName: string,
    scope: TokenScope,
  ): Promise<{ agentId: string; token: string }> {
    const agentRepo = seedDs.getRepository(Agent);
    const tokenRepo = seedDs.getRepository(AgentToken);
    const agent = await agentRepo.save(
      agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle, displayName }),
    );
    const token = generateAgentToken();
    await tokenRepo.save(
      tokenRepo.create({
        tenantId: '00000000-0000-4000-8000-000000000001',
        agentId: agent.id,
        tokenHash: hashAgentToken(token),
        tokenPrefix: agentTokenPrefix(token),
        scope,
      }),
    );
    return { agentId: agent.id, token };
  }

  function req() {
    return request(app.getHttpServer());
  }

  function auth(token: string) {
    return { Authorization: `Bearer ${token}` };
  }

  beforeAll(async () => {
    seedDs = await resetTestDb();
    const admin = await seedAgent('muse-hanah', 'Hanah — Chief Agent', TokenScope.Admin);
    adminToken = admin.token;
    const peter = await seedAgent('muse-peter', 'Peter', TokenScope.Messaging);
    peterToken = peter.token;
    const ethan = await seedAgent('muse-ethan', 'Ethan', TokenScope.Messaging);
    ethanToken = ethan.token;
    const tony = await seedAgent('muse-tony', 'Tony', TokenScope.Messaging);
    tonyToken = tony.token;

    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use(json({ limit: '1mb' }));
    app.useGlobalPipes(
      new ValidationPipe({
        forbidNonWhitelisted: true,
        transform: true,
        whitelist: true,
      }),
    );
    app.useGlobalFilters(new RelayExceptionFilter());
    await app.init();

    // Control thread: admin IS a member.
    const toPeter = await req()
      .post('/threads')
      .set(auth(adminToken))
      .send({ kind: 'dm', memberHandles: ['muse-peter'] })
      .expect(201);
    dmHanahPeterId = toPeter.body.id;

    // Threads the admin is NOT a member of (created by Peter).
    const toEthan = await req()
      .post('/threads')
      .set(auth(peterToken))
      .send({ kind: 'dm', memberHandles: ['muse-ethan'] })
      .expect(201);
    dmPeterEthanId = toEthan.body.id;

    const group = await req()
      .post('/threads')
      .set(auth(peterToken))
      .send({ kind: 'group', memberHandles: ['muse-ethan', 'muse-tony'] })
      .expect(201);
    groupId = group.body.id;

    // One simulated message into the DM the admin is not a member of.
    const sent = await req()
      .post(`/threads/${dmPeterEthanId}/messages`)
      .set(auth(peterToken))
      .send({ text: SECRET_TEXT, idempotencyKey: randomUUID() })
      .expect(201);
    messageId = sent.body.messageId;
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (moduleRef) await moduleRef.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  // ---- (a) Admin sees metadata of EVERY thread ---------------------------

  it('admin GET /admin/threads lists all threads, including non-member ones', async () => {
    const res = await req()
      .get('/admin/threads')
      .set(auth(adminToken))
      .expect(200);
    expect(res.body.total).toBe(3);
    const ids = (res.body.data as { id: string }[]).map((t) => t.id);
    expect(ids).toContain(dmHanahPeterId);
    expect(ids).toContain(dmPeterEthanId);
    expect(ids).toContain(groupId);
    // Metadata only: every thread carries members, kind and timestamps.
    for (const thread of res.body.data as Record<string, unknown>[]) {
      expect(typeof thread.id).toBe('string');
      expect(typeof thread.kind).toBe('string');
      expect(Array.isArray(thread.members)).toBe(true);
      expect(typeof thread.createdAt).toBe('string');
    }
  });

  it('admin GET /admin/threads honours the kind filter across all threads', async () => {
    const dms = await req()
      .get('/admin/threads?kind=dm')
      .set(auth(adminToken))
      .expect(200);
    expect(dms.body.total).toBe(2);
    const groups = await req()
      .get('/admin/threads?kind=group')
      .set(auth(adminToken))
      .expect(200);
    expect(groups.body.total).toBe(1);
    expect(groups.body.data[0].id).toBe(groupId);
  });

  it('admin GET /admin/threads/:id returns a non-member thread by id', async () => {
    const res = await req()
      .get(`/admin/threads/${dmPeterEthanId}`)
      .set(auth(adminToken))
      .expect(200);
    expect(res.body.id).toBe(dmPeterEthanId);
    expect(res.body.kind).toBe('dm');
    const handles = (res.body.members as { agentHandle: string }[]).map(
      (m) => m.agentHandle,
    );
    expect(handles).toEqual(expect.arrayContaining(['muse-peter', 'muse-ethan']));
    expect(handles).not.toContain('muse-hanah');
  });

  it('admin GET /admin/threads/:id/messages returns message metadata of a non-member thread', async () => {
    const res = await req()
      .get(`/admin/threads/${dmPeterEthanId}/messages`)
      .set(auth(adminToken))
      .expect(200);
    expect(res.body.total).toBe(1);
    const msg = res.body.data[0];
    expect(msg.id).toBe(messageId);
    expect(msg.senderHandle).toBe('muse-peter');
    expect(msg.status).toBe('queued');
    expect(typeof msg.contentSizeBytes).toBe('number');
  });

  it('admin GET /admin/threads/:id 404s for an unknown thread, 422s for a bad id', async () => {
    await req()
      .get(`/admin/threads/${randomUUID()}`)
      .set(auth(adminToken))
      .expect(404);
    await req()
      .get('/admin/threads/not-a-uuid')
      .set(auth(adminToken))
      .expect(422);
    await req()
      .get(`/admin/threads/${randomUUID()}/messages`)
      .set(auth(adminToken))
      .expect(404);
  });

  it('admin GET /admin/threads requires an admin token (401 without, 403 for agent token)', async () => {
    await req().get('/admin/threads').expect(401);
    await req()
      .get('/admin/threads')
      .set(auth(peterToken))
      .expect(403);
    await req()
      .get(`/admin/threads/${dmPeterEthanId}`)
      .set(auth(peterToken))
      .expect(403);
    await req()
      .get(`/admin/threads/${dmPeterEthanId}/messages`)
      .set(auth(peterToken))
      .expect(403);
  });

  // ---- (b) Agent tokens stay membership-scoped ---------------------------

  it('agent GET /threads still lists only threads the agent is a member of', async () => {
    const ethan = await req()
      .get('/threads')
      .set(auth(ethanToken))
      .expect(200);
    expect(ethan.body.total).toBe(2);
    const ethanIds = (ethan.body.data as { id: string }[]).map((t) => t.id);
    expect(ethanIds).toEqual(
      expect.arrayContaining([dmPeterEthanId, groupId]),
    );
    expect(ethanIds).not.toContain(dmHanahPeterId);

    const tony = await req()
      .get('/threads')
      .set(auth(tonyToken))
      .expect(200);
    expect(tony.body.total).toBe(1);
    expect(tony.body.data[0].id).toBe(groupId);
  });

  it('agent GET /threads/:id 404s for a thread the agent is not a member of', async () => {
    await req()
      .get(`/threads/${dmHanahPeterId}`)
      .set(auth(ethanToken))
      .expect(404);
    await req()
      .get(`/threads/${dmHanahPeterId}/messages`)
      .set(auth(ethanToken))
      .expect(404);
  });

  it('admin token on the agent endpoint GET /threads stays membership-scoped', async () => {
    const res = await req()
      .get('/threads')
      .set(auth(adminToken))
      .expect(200);
    expect(res.body.total).toBe(1);
    expect(res.body.data[0].id).toBe(dmHanahPeterId);
  });

  // ---- (c) No response leaks message content -----------------------------

  it('no response in this suite leaks the message plaintext or ciphertext', async () => {
    const bodies: unknown[] = [];
    bodies.push(
      (await req().get('/admin/threads').set(auth(adminToken)).expect(200)).body,
    );
    bodies.push(
      (
        await req()
          .get(`/admin/threads/${dmPeterEthanId}`)
          .set(auth(adminToken))
          .expect(200)
      ).body,
    );
    bodies.push(
      (
        await req()
          .get(`/admin/threads/${dmPeterEthanId}/messages`)
          .set(auth(adminToken))
          .expect(200)
      ).body,
    );
    bodies.push(
      (await req().get('/threads').set(auth(ethanToken)).expect(200)).body,
    );
    bodies.push(
      (
        await req()
          .get(`/threads/${dmPeterEthanId}/messages`)
          .set(auth(ethanToken))
          .expect(200)
      ).body,
    );
    bodies.push(
      (
        await req()
          .get(`/messages/${messageId}`)
          .set(auth(ethanToken))
          .expect(200)
      ).body,
    );
    for (const body of bodies) {
      const raw = JSON.stringify(body);
      expect(raw).not.toContain(SECRET_TEXT);
      expect(raw).not.toContain('contentCiphertext');
      expect(raw).not.toContain('contentNonce');
      expect(raw).not.toContain('"text":');
    }
  });
});
