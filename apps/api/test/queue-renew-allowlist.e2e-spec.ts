/**
 * Lease renewal + allowlist admin end-to-end tests (M3, Worker B) —
 * real HTTP via supertest, real AppModule, real PostgreSQL on the
 * scratch database `kanso_relay_test` (see `test-db.ts`; NEVER
 * `kanso_relay_dev`).
 *
 * Run: `pnpm --filter @kanso-relay/api test:e2e --runInBand`
 * (suites sharing one scratch DB must not run in parallel).
 * Requires a reachable PostgreSQL. All data is simulated; the master
 * key is generated fresh per run.
 *
 * Flow: admin seeds -> DM threads -> allowlist admin CRUD (201/409/
 * 422/404/403) + send-time enforcement -> lease renewal happy path,
 * ownership, expiry and cap (422s) -> allowlist removal restores the
 * default-open rule.
 */
// Test-environment isolation MUST be imported first (see test-env.ts):
// it deletes a leaked DATABASE_URL from the shell and points DATABASE_*
// at the scratch DB. (This suite previously did the same inline; the
// shared helper replaces it so every suite is isolated the same way.)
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

describe('Lease renewal + allowlist admin (e2e, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let app: INestApplication;

  let hanahToken: string;
  let peterToken: string;
  let hanahId: string;
  let peterId: string;
  let ethanId: string;
  let dmPeterId: string;
  let dmEthanId: string;
  /** Batch left claimed by the ownership test, for the expiry test. */
  let expiryBatchId: string;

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

  function sendTo(threadId: string, text: string): request.Test {
    return req()
      .post(`/threads/${threadId}/messages`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ text, idempotencyKey: randomUUID() });
  }

  beforeAll(async () => {
    seedDs = await resetTestDb();
    const hanah = await seedAgent(
      'muse-hanah',
      'Hanah — Chief Agent',
      TokenScope.Admin,
    );
    hanahId = hanah.agentId;
    hanahToken = hanah.token;
    const peter = await seedAgent(
      'muse-peter',
      'Peter',
      TokenScope.Messaging,
    );
    peterId = peter.agentId;
    peterToken = peter.token;
    const ethan = await seedAgent(
      'muse-ethan',
      'Ethan',
      TokenScope.Messaging,
    );
    ethanId = ethan.agentId;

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

    // DM threads are created BEFORE any allowlist row closes the list
    // (thread creation also enforces the allowlist).
    const toPeter = await req()
      .post('/threads')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ kind: 'dm', memberHandles: ['muse-peter'] })
      .expect(201);
    dmPeterId = toPeter.body.id;
    const toEthan = await req()
      .post('/threads')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ kind: 'dm', memberHandles: ['muse-ethan'] })
      .expect(201);
    dmEthanId = toEthan.body.id;
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (moduleRef) await moduleRef.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  // ---- Allowlist admin ---------------------------------------------------

  it('GET /admin/allowlist starts empty', async () => {
    const res = await req()
      .get('/admin/allowlist')
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(res.body.total).toBe(0);
    expect(res.body.data).toEqual([]);
  });

  it('POST /admin/allowlist adds a row and audits allowlist.add', async () => {
    const res = await req()
      .post('/admin/allowlist')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ senderAgentId: hanahId, recipientAgentId: peterId })
      .expect(201);
    expect(res.body).toMatchObject({
      senderAgentId: hanahId,
      senderHandle: 'muse-hanah',
      recipientAgentId: peterId,
      recipientHandle: 'muse-peter',
    });
    const audit = await req()
      .get('/admin/audit-logs')
      .query({ action: 'allowlist.add' })
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(audit.body.total).toBe(1);
    expect(audit.body.data[0]).toMatchObject({
      action: 'allowlist.add',
      targetType: 'allowlist',
    });
  });

  it('POST /admin/allowlist: duplicate 409, self 422, unknown 404, agent token 403', async () => {
    await req()
      .post('/admin/allowlist')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ senderAgentId: hanahId, recipientAgentId: peterId })
      .expect(409)
      .expect((res) => expect(res.body.error.code).toBe('DUPLICATE_REQUEST'));
    await req()
      .post('/admin/allowlist')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ senderAgentId: hanahId, recipientAgentId: hanahId })
      .expect(422)
      .expect((res) => expect(res.body.error.code).toBe('VALIDATION_ERROR'));
    await req()
      .post('/admin/allowlist')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ senderAgentId: hanahId, recipientAgentId: randomUUID() })
      .expect(404)
      .expect((res) => expect(res.body.error.code).toBe('NOT_FOUND'));
    await req()
      .post('/admin/allowlist')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ senderAgentId: hanahId, recipientAgentId: ethanId })
      .expect(403)
      .expect((res) => expect(res.body.error.code).toBe('FORBIDDEN'));
  });

  it('GET /admin/allowlist filters by sender; bad UUID 422', async () => {
    const all = await req()
      .get('/admin/allowlist')
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(all.body.total).toBe(1);
    const filtered = await req()
      .get('/admin/allowlist')
      .query({ senderAgentId: hanahId })
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(filtered.body.total).toBe(1);
    const none = await req()
      .get('/admin/allowlist')
      .query({ senderAgentId: peterId })
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(none.body.total).toBe(0);
    await req()
      .get('/admin/allowlist')
      .query({ senderAgentId: 'not-a-uuid' })
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(422);
  });

  it('allowlist row closes the list: send to ethan 403, to peter 201', async () => {
    await sendTo(dmEthanId, 'should be blocked by the allowlist')
      .expect(403)
      .expect((res) => expect(res.body.error.code).toBe('FORBIDDEN'));
    await sendTo(dmPeterId, 'allowed by the allowlist')
      .expect(201)
      .expect((res) => expect(res.body.duplicate).toBe(false));
  });

  // ---- Lease renewal -----------------------------------------------------

  it('POST /queue/renew extends a live lease and bumps renewalCount', async () => {
    const claim = await req()
      .post('/queue/claim')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({})
      .expect(200);
    expect(claim.body.count).toBe(1);
    const batchId: string = claim.body.batchId;
    const entryId: string = claim.body.entries[0].id;
    expect(claim.body.entries[0].renewalCount).toBe(0);
    expect(claim.body.leaseSeconds).toBe(300);

    const before = Date.now();
    const renewed = await req()
      .post('/queue/renew')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ batchId })
      .expect(200);
    expect(renewed.body).toMatchObject({
      batchId,
      leaseSeconds: 300,
      renewed: [entryId],
      notRenewable: [],
    });
    const leaseMs = new Date(renewed.body.leasedUntil).getTime() - before;
    expect(leaseMs).toBeGreaterThanOrEqual(299_000);
    expect(leaseMs).toBeLessThanOrEqual(301_000);

    const listed = await req()
      .get('/queue')
      .query({ status: 'claimed' })
      .set('Authorization', `Bearer ${peterToken}`)
      .expect(200);
    expect(listed.body.data[0].renewalCount).toBe(1);

    // Second renew: renewalCount 2, still 200.
    await req()
      .post('/queue/renew')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ batchId })
      .expect(200);
    const listed2 = await req()
      .get('/queue')
      .query({ status: 'claimed' })
      .set('Authorization', `Bearer ${peterToken}`)
      .expect(200);
    expect(listed2.body.data[0].renewalCount).toBe(2);

    // Ack the batch, then renew must fail: no live lease left.
    await req()
      .post('/queue/ack')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ batchId, entryIds: [entryId] })
      .expect(200);
    await req()
      .post('/queue/renew')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ batchId })
      .expect(422)
      .expect((res) => expect(res.body.error.code).toBe('VALIDATION_ERROR'));
  });

  it('POST /queue/renew: other agent 404, unknown batch 404, bad UUID 422', async () => {
    await sendTo(dmPeterId, 'renew ownership probe').expect(201);
    const claim = await req()
      .post('/queue/claim')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({})
      .expect(200);
    const batchId: string = claim.body.batchId;
    await req()
      .post('/queue/renew')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ batchId })
      .expect(404)
      .expect((res) => expect(res.body.error.code).toBe('NOT_FOUND'));
    await req()
      .post('/queue/renew')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ batchId: randomUUID() })
      .expect(404);
    await req()
      .post('/queue/renew')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ batchId: 'not-a-uuid' })
      .expect(422);
    // Leave the batch claimed for the next test (expiry + cap).
    expiryBatchId = batchId;
    expect(batchId).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('POST /queue/renew: expired lease 422, then requeue; cap 422', async () => {
    // Backdate the lease to simulate expiry (no 300 s wait). The batch
    // id was captured before backdating: any GET /queue would requeue
    // the expired lease first, so the claimed state is not observable
    // through a read after this point.
    await seedDs.query(
      `UPDATE queue_entries SET leased_until = now() - interval '1 second' WHERE status = 'claimed'`,
    );
    await req()
      .post('/queue/renew')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ batchId: expiryBatchId })
      .expect(422)
      .expect((res) =>
        expect(res.body.error.message).toMatch(/Lease expired/),
      );

    // GET /queue requeues the expired lease: the entry is pending again.
    const pending = await req()
      .get('/queue')
      .set('Authorization', `Bearer ${peterToken}`)
      .expect(200);
    expect(pending.body.total).toBe(1);

    // Claim again, force renewal_count to the cap, renew must fail.
    // The requeued entry carries a 10 s retry backoff; backdate it to
    // simulate the backoff elapsing (no real wait).
    await seedDs.query(
      `UPDATE queue_entries SET next_retry_at = now() - interval '1 second' WHERE status = 'pending'`,
    );
    const claim = await req()
      .post('/queue/claim')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({})
      .expect(200);
    const batch2: string = claim.body.batchId;
    await seedDs.query(
      `UPDATE queue_entries SET renewal_count = 10 WHERE batch_id = $1`,
      [batch2],
    );
    await req()
      .post('/queue/renew')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ batchId: batch2 })
      .expect(422)
      .expect((res) =>
        expect(res.body.error.message).toMatch(/renewal limit/),
      );
    // Clean up: ack so no claimed entries leak into later tests.
    await req()
      .post('/queue/ack')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ batchId: batch2, entryIds: [claim.body.entries[0].id] })
      .expect(200);
  });

  // ---- Allowlist removal restores default-open ---------------------------

  it('DELETE /admin/allowlist is idempotent and restores default-open', async () => {
    const missing = await req()
      .delete(`/admin/allowlist/${hanahId}/${ethanId}`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(missing.body).toEqual({ removed: false });
    const removed = await req()
      .delete(`/admin/allowlist/${hanahId}/${peterId}`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(removed.body).toEqual({ removed: true });
    const list = await req()
      .get('/admin/allowlist')
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(list.body.total).toBe(0);
    // No rows left: hanah may message ethan again (default-open).
    await sendTo(dmEthanId, 'allowed again after removal').expect(201);
  });
});
