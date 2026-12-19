/**
 * M5 security review end-to-end tests (Worker A — Security Review) —
 * real HTTP via supertest, real AppModule, real PostgreSQL on the
 * scratch database `kanso_relay_test` (see `test-db.ts`; NEVER
 * `kanso_relay_dev`). All data is simulated; the master key is
 * generated fresh per run.
 *
 * Run: `pnpm --filter @kanso-relay/api test:e2e --runInBand`
 * (suites sharing one scratch DB must not run in parallel).
 *
 * Coverage (acceptance criterion A9 + M5 security findings):
 * - Wrong / revoked / expired / other-agent tokens over live HTTP
 *   (401/403 per the rest.md §3 contract) with no content leaked in
 *   any error body.
 * - Non-member group read is 404 and leaks nothing; metadata
 *   endpoints never return a `text` field.
 * - Live HTTP rate limiting: 60 req/min for agent tokens
 *   (scope=messaging), 120 req/min for admin tokens (scope=admin —
 *   Owner decision 2026-12-08, ADR-0015), enforced on real requests
 *   over REST; the MCP path shares the same service.
 * - Break-glass boundaries: a messaging token cannot inspect/purge
 *   (403); inspect audit metadata carries the reason and no content.
 * - Admin-scope boundaries (ADR-0013, Owner approval 2026-12-08
 *   09:55): the admin-scope describe below is SKIPPED until Worker
 *   E's `m5/admin-scope` branch merges — it asserts the new
 *   `GET /admin/threads*` endpoints, which do not exist on main yet.
 *   Worker E's own suite (`test/m5/admin-scope.e2e-spec.ts`) is the
 *   live verification of that behaviour in the meantime.
 */
import './test-env';
import { randomUUID } from 'node:crypto';
import { json } from 'express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Agent } from '../src/database/entities/agent.entity';
import { AgentToken, TokenScope } from '../src/database/entities/agent-token.entity';
import {
  agentTokenPrefix,
  generateAgentToken,
  hashAgentToken,
} from '../src/auth/token.util';
import { RelayExceptionFilter } from '../src/common/http-exception.filter';
import { AppModule } from '../src/app.module';
import { dropTestDb, resetTestDb } from './test-db';
import { restoreTestEnv } from './test-env';

/** Distinctive simulated plaintext — must never appear in a response. */
const SECRET_TEXT = 'SIMULATED m5-security leak-check bravo 4d8e2b';
/** Distinctive break-glass plaintext for the audit-metadata checks. */
const INSPECT_TEXT = 'SIMULATED m5-security inspect-check charlie 9c1f77';

describe('M5 security review (e2e, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let app: INestApplication;
  let http: ReturnType<typeof request>;

  let hanahToken: string;
  let peterToken: string;
  let peterId: string;
  let ethanToken: string;
  let tonyToken: string;
  let rateLimitToken: string;
  let admin2Token: string;

  let groupThreadId: string;
  let groupMessageId: string;
  let dmThreadId: string;
  let inspectMessageId: string;

  /** Insert an agent + one token directly (bootstrap, before any HTTP). */
  async function seedAgent(
    handle: string,
    displayName: string,
    scope: TokenScope,
    expiresAt?: Date | null,
  ): Promise<{ agentId: string; token: string; tokenId: string }> {
    const agentRepo = seedDs.getRepository(Agent);
    const tokenRepo = seedDs.getRepository(AgentToken);
    const agent = await agentRepo.save(
      agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle, displayName }),
    );
    const token = generateAgentToken();
    const row = await tokenRepo.save(
      tokenRepo.create({
        tenantId: '00000000-0000-4000-8000-000000000001',
        agentId: agent.id,
        tokenHash: hashAgentToken(token),
        tokenPrefix: agentTokenPrefix(token),
        scope,
        expiresAt: expiresAt ?? null,
      }),
    );
    return { agentId: agent.id, token, tokenId: row.id };
  }

  beforeAll(async () => {
    seedDs = await resetTestDb();
    const hanah = await seedAgent('muse-hanah', 'Hanah — Chief Agent', TokenScope.Admin);
    hanahToken = hanah.token;
    const peter = await seedAgent('muse-peter', 'Peter', TokenScope.Messaging);
    peterId = peter.agentId;
    peterToken = peter.token;
    const ethan = await seedAgent('muse-ethan', 'Ethan', TokenScope.Messaging);
    ethanToken = ethan.token;
    const tony = await seedAgent('muse-tony', 'Tony', TokenScope.Messaging);
    tonyToken = tony.token;
    // Dedicated agents so the burst tests never touch a shared bucket.
    rateLimitToken = (await seedAgent('muse-ratelimit', 'Rate Limit Probe', TokenScope.Messaging)).token;
    admin2Token = (await seedAgent('muse-admin2', 'Admin Burst Probe', TokenScope.Admin)).token;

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
    http = request(app.getHttpServer());

    // Group peter+ethan+tony — hanah (admin) is NOT a member.
    const group = await http
      .post('/threads')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ kind: 'group', memberHandles: ['muse-ethan', 'muse-tony'] })
      .expect(201);
    groupThreadId = group.body.id;
    const sent = await http
      .post(`/threads/${groupThreadId}/messages`)
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ text: SECRET_TEXT, idempotencyKey: randomUUID() })
      .expect(201);
    groupMessageId = sent.body.messageId;

    // DM hanah<->peter for the break-glass checks.
    const dm = await http
      .post('/threads')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ kind: 'dm', memberHandles: ['muse-peter'] })
      .expect(201);
    dmThreadId = dm.body.id;
    const inspectSent = await http
      .post(`/threads/${dmThreadId}/messages`)
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ text: INSPECT_TEXT, idempotencyKey: randomUUID() })
      .expect(201);
    inspectMessageId = inspectSent.body.messageId;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  // ---- A9: token failures over live HTTP ---------------------------------

  describe('A9 — wrong / revoked / expired tokens (live HTTP)', () => {
    it('unknown token is 401 UNAUTHORIZED', async () => {
      const res = await http
        .get('/me')
        .set('Authorization', `Bearer kr_${'0'.repeat(64)}`)
        .expect(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
      expect(JSON.stringify(res.body)).not.toContain('kr_');
    });

    it('missing header is 401 UNAUTHORIZED', async () => {
      await http.get('/me').expect(401);
    });

    it('expired token is 401 UNAUTHORIZED', async () => {
      const expired = await seedAgent(
        'muse-expired',
        'Expired',
        TokenScope.Messaging,
        new Date(Date.now() - 60_000),
      );
      const res = await http
        .get('/me')
        .set('Authorization', `Bearer ${expired.token}`)
        .expect(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
    });

    it('revoked token is 403 FORBIDDEN', async () => {
      const issued = await http
        .post(`/admin/agents/${peterId}/tokens`)
        .set('Authorization', `Bearer ${hanahToken}`)
        .send({})
        .expect(201);
      await http
        .post(`/admin/tokens/${issued.body.tokenId}/revoke`)
        .set('Authorization', `Bearer ${hanahToken}`)
        .send({})
        .expect(200);
      const res = await http
        .get('/me')
        .set('Authorization', `Bearer ${issued.body.token}`)
        .expect(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
      expect(JSON.stringify(res.body)).not.toContain(issued.body.token);
    });

    it('messaging token on an admin endpoint is 403 FORBIDDEN', async () => {
      await http
        .get('/admin/agents')
        .set('Authorization', `Bearer ${peterToken}`)
        .expect(403);
    });
  });

  // ---- A9: mailbox / group isolation, no content leak --------------------

  describe('A9 — isolation: non-member reads leak nothing', () => {
    it('non-member group read is 404 and the body has no content', async () => {
      const thread = await http
        .get(`/threads/${groupThreadId}`)
        .set('Authorization', `Bearer ${hanahToken}`)
        .expect(404);
      expect(JSON.stringify(thread.body)).not.toContain(SECRET_TEXT);
      const messages = await http
        .get(`/threads/${groupThreadId}/messages`)
        .set('Authorization', `Bearer ${hanahToken}`)
        .expect(404);
      expect(JSON.stringify(messages.body)).not.toContain(SECRET_TEXT);
      const one = await http
        .get(`/messages/${groupMessageId}`)
        .set('Authorization', `Bearer ${hanahToken}`)
        .expect(404);
      expect(JSON.stringify(one.body)).not.toContain(SECRET_TEXT);
    });

    it("other agent's queue read by handle is 403 and leaks nothing", async () => {
      const res = await http
        .get('/queue')
        .query({ recipientHandle: 'muse-peter' })
        .set('Authorization', `Bearer ${tonyToken}`)
        .expect(403);
      expect(JSON.stringify(res.body)).not.toContain(SECRET_TEXT);
    });

    it('metadata endpoints never return a text field', async () => {
      const list = await http
        .get(`/threads/${groupThreadId}/messages`)
        .set('Authorization', `Bearer ${ethanToken}`)
        .expect(200);
      expect(list.body.total).toBe(1);
      expect(list.body.data[0]).not.toHaveProperty('text');
      expect(list.body.data[0]).not.toHaveProperty('contentCiphertext');
      expect(JSON.stringify(list.body)).not.toContain(SECRET_TEXT);
      const one = await http
        .get(`/messages/${groupMessageId}`)
        .set('Authorization', `Bearer ${ethanToken}`)
        .expect(200);
      expect(one.body).not.toHaveProperty('text');
    });
  });

  // ---- Live HTTP rate limiting (60 req/min/agent) ------------------------

  describe('rate limiting — live HTTP burst past 60 req/min', () => {
    it('agent token: 70 rapid requests -> some 429 RATE_LIMITED, successes <= 62', async () => {
      let ok = 0;
      let limited = 0;
      for (let i = 0; i < 70; i++) {
        const res = await http
          .get('/me')
          .set('Authorization', `Bearer ${rateLimitToken}`);
        if (res.status === 200) ok++;
        else if (res.status === 429) {
          limited++;
          expect(res.body.error.code).toBe('RATE_LIMITED');
        } else {
          throw new Error(`unexpected status ${res.status}: ${JSON.stringify(res.body)}`);
        }
      }
      // Token bucket: capacity 60, refills 1/s; 70 rapid requests take
      // ~1 s, so at most ~2 refills can land during the burst.
      expect(limited).toBeGreaterThanOrEqual(1);
      expect(ok).toBeLessThanOrEqual(62);
    });

    it('admin token: 70 rapid admin requests -> all 200 (120/min admin bucket, ADR-0015)', async () => {
      let ok = 0;
      let limited = 0;
      for (let i = 0; i < 70; i++) {
        const res = await http
          .get('/admin/queues')
          .set('Authorization', `Bearer ${admin2Token}`);
        if (res.status === 200) ok++;
        else if (res.status === 429) {
          limited++;
          expect(res.body.error.code).toBe('RATE_LIMITED');
        } else {
          throw new Error(`unexpected status ${res.status}: ${JSON.stringify(res.body)}`);
        }
      }
      // Admin bucket is 120/min: 70 requests fit with room to spare.
      expect(limited).toBe(0);
      expect(ok).toBe(70);
    });

    it('admin token: 130 rapid admin requests -> some 429 RATE_LIMITED, successes <= 126', async () => {
      // Fresh admin agent so this burst starts from a full 120 bucket.
      const probe = await seedAgent('muse-admin3', 'Admin Burst Probe 2', TokenScope.Admin);
      let ok = 0;
      let limited = 0;
      for (let i = 0; i < 130; i++) {
        const res = await http
          .get('/admin/queues')
          .set('Authorization', `Bearer ${probe.token}`);
        if (res.status === 200) ok++;
        else if (res.status === 429) {
          limited++;
          expect(res.body.error.code).toBe('RATE_LIMITED');
        } else {
          throw new Error(`unexpected status ${res.status}: ${JSON.stringify(res.body)}`);
        }
      }
      // Token bucket: capacity 120, refills 2/s; 130 rapid requests take
      // ~1-2 s, so a few refills can land during the burst.
      expect(limited).toBeGreaterThanOrEqual(1);
      expect(ok).toBeLessThanOrEqual(126);
    });
  });

  // ---- Break-glass boundaries --------------------------------------------

  describe('break-glass — only admin + reason, audited, metadata-only', () => {
    it('messaging token cannot inspect (403) or purge (403)', async () => {
      const inspect = await http
        .post(`/admin/messages/${inspectMessageId}/inspect`)
        .set('Authorization', `Bearer ${peterToken}`)
        .send({ reason: 'agent trying to inspect' })
        .expect(403);
      expect(JSON.stringify(inspect.body)).not.toContain(INSPECT_TEXT);
      await http
        .post(`/admin/messages/${inspectMessageId}/purge`)
        .set('Authorization', `Bearer ${peterToken}`)
        .send({ reason: 'agent trying to purge' })
        .expect(403);
    });

    it('admin inspect without a reason is 422', async () => {
      await http
        .post(`/admin/messages/${inspectMessageId}/inspect`)
        .set('Authorization', `Bearer ${hanahToken}`)
        .send({})
        .expect(422);
    });

    it('admin inspect is audited with the reason and no content', async () => {
      const reason = 'M5 security review: verify inspect audit is metadata-only';
      const inspected = await http
        .post(`/admin/messages/${inspectMessageId}/inspect`)
        .set('Authorization', `Bearer ${hanahToken}`)
        .send({ reason })
        .expect(200);
      expect(inspected.body).toMatchObject({ contentRedacted: true });
      expect(inspected.body).not.toHaveProperty('text');
      expect(inspected.body).not.toHaveProperty('parts');
      expect(inspected.body).not.toHaveProperty('extensions');
      expect(JSON.stringify(inspected.body)).not.toContain(INSPECT_TEXT);
      const logs = await http
        .get('/admin/audit-logs')
        .query({ action: 'message.inspect', targetId: inspectMessageId })
        .set('Authorization', `Bearer ${hanahToken}`)
        .expect(200);
      expect(logs.body.total).toBe(1);
      expect(logs.body.data[0].metadata).toMatchObject({ reason });
      expect(JSON.stringify(logs.body)).not.toContain(INSPECT_TEXT);
    });

    it('admin queue read by handle is 403 — no queue bypass for admin', async () => {
      await http
        .get('/queue')
        .query({ recipientHandle: 'muse-peter' })
        .set('Authorization', `Bearer ${hanahToken}`)
        .expect(403);
    });
  });

  // ---- Admin thread scope (ADR-0013) — PENDING Worker E ------------------
  //
  // Owner approval 2026-12-08 09:55: Relay Admin may monitor metadata of
  // ALL threads, delivery status and queues, without thread membership;
  // no default right to read content outside break-glass. Worker E
  // implemented this on branch `m5/admin-scope` (ADR-0013, new endpoints
  // `GET /admin/threads`, `GET /admin/threads/:id`,
  // `GET /admin/threads/:id/messages`; the agent endpoints stay
  // membership-scoped). These tests assert that approved contract and
  // were un-skipped by the coordinator after `m5/admin-scope` merged.
  // Worker E's own suite (`apps/api/test/m5/admin-scope.e2e-spec.ts`)
  // covers the same behaviour live.
  describe('admin thread scope — ADR-0013', () => {
    it('admin GET /admin/threads lists all threads, including non-member ones', async () => {
      const res = await http
        .get('/admin/threads')
        .set('Authorization', `Bearer ${hanahToken}`)
        .expect(200);
      const ids = (res.body.data as { id: string }[]).map((t) => t.id);
      expect(ids).toContain(groupThreadId);
      expect(ids).toContain(dmThreadId);
    });

    it('admin GET /admin/threads/:id returns a non-member thread by id', async () => {
      const res = await http
        .get(`/admin/threads/${groupThreadId}`)
        .set('Authorization', `Bearer ${hanahToken}`)
        .expect(200);
      expect(res.body.id).toBe(groupThreadId);
      expect(res.body).not.toHaveProperty('text');
    });

    it('admin GET /admin/threads/:id/messages is metadata only, never content', async () => {
      const res = await http
        .get(`/admin/threads/${groupThreadId}/messages`)
        .set('Authorization', `Bearer ${hanahToken}`)
        .expect(200);
      expect(res.body.total).toBe(1);
      expect(res.body.data[0]).not.toHaveProperty('text');
      expect(res.body.data[0]).not.toHaveProperty('contentCiphertext');
      expect(JSON.stringify(res.body)).not.toContain(SECRET_TEXT);
    });

    it('admin GET /admin/threads requires an admin token (401 without, 403 for agent token)', async () => {
      await http.get('/admin/threads').expect(401);
      await http
        .get('/admin/threads')
        .set('Authorization', `Bearer ${peterToken}`)
        .expect(403);
    });

    it('admin token on the agent endpoint GET /threads stays membership-scoped', async () => {
      const res = await http
        .get('/threads')
        .set('Authorization', `Bearer ${hanahToken}`)
        .expect(200);
      const ids = (res.body.data as { id: string }[]).map((t) => t.id);
      expect(ids).not.toContain(groupThreadId);
      expect(ids).toContain(dmThreadId);
    });

    it('no response in this suite leaks the message plaintext', async () => {
      const bodies = await Promise.all([
        http.get('/admin/threads').set('Authorization', `Bearer ${hanahToken}`),
        http.get(`/admin/threads/${groupThreadId}`).set('Authorization', `Bearer ${hanahToken}`),
        http.get(`/admin/threads/${groupThreadId}/messages`).set('Authorization', `Bearer ${hanahToken}`),
      ]);
      for (const res of bodies) {
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toContain(SECRET_TEXT);
      }
    });
  });
});
