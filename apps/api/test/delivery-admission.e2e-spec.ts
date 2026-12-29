import { randomBytes, randomUUID } from 'node:crypto';
import './test-env';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { hashAgentToken } from '../src/auth/token.util';
import { CryptoModule } from '../src/crypto/crypto.module';
import { Agent } from '../src/database/entities/agent.entity';
import {
  AgentToken,
  TokenScope,
} from '../src/database/entities/agent-token.entity';
import { DeliveryAdmissionEvidence20261229110000 } from '../src/database/migrations/20261229110000-DeliveryAdmissionEvidence';
import { DeliveryModule } from '../src/delivery/delivery.module';
import { MessagingModule } from '../src/messaging/messaging.module';
import { MessagingService } from '../src/messaging/messaging.service';
import { QueueModule } from '../src/queue/queue.module';
import { ThreadKind } from '../src/database/entities/thread.entity';
import {
  TEST_ENTITIES,
  dropTestDb,
  resetTestDb,
  testDbOptions,
} from './test-db';
import { restoreTestEnv } from './test-env';

process.env.MASTER_KEY = randomBytes(32).toString('hex');
const TENANT = '00000000-0000-4000-8000-000000000001';
const ADMIN_TOKEN = `kr_${'a'.repeat(64)}`;
const PETER_TOKEN = `kr_${'b'.repeat(64)}`;

// S1 admission/evidence (spec 2026-12-29) against real PostgreSQL:
// CAS grant + owner binding, in_doubt blocking, exact receipt
// binding, evidence idempotency, expand-only migration.
describe('Delivery admission/evidence S1 (integration)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let app: INestApplication;
  let ds: DataSource;
  let messaging: MessagingService;
  let hanah: Agent;
  let peter: Agent;
  let nodeToken: string;
  let nodeId: string;
  let registrationId: string;
  let routeEpoch: number;

  const http = () => request(app.getHttpServer());
  const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
  const asPeter = { Authorization: `Bearer ${PETER_TOKEN}` };
  const asNode = () => ({ Authorization: `Bearer ${nodeToken}` });

  beforeAll(async () => {
    seedDs = await resetTestDb();
    const agentRepo = seedDs.getRepository(Agent);
    [hanah, peter] = await agentRepo.save([
      agentRepo.create({ tenantId: TENANT, handle: 'muse-hanah' }),
      agentRepo.create({ tenantId: TENANT, handle: 'muse-peter' }),
    ]);
    const tokenRepo = seedDs.getRepository(AgentToken);
    await tokenRepo.save([
      tokenRepo.create({
        tenantId: TENANT,
        agentId: hanah.id,
        tokenHash: hashAgentToken(ADMIN_TOKEN),
        tokenPrefix: ADMIN_TOKEN.slice(0, 10),
        scope: TokenScope.Admin,
      }),
      tokenRepo.create({
        tenantId: TENANT,
        agentId: peter.id,
        tokenHash: hashAgentToken(PETER_TOKEN),
        tokenPrefix: PETER_TOKEN.slice(0, 10),
        scope: TokenScope.Messaging,
      }),
    ]);
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          ...testDbOptions(),
          entities: TEST_ENTITIES,
          synchronize: false,
        } as never),
        CryptoModule,
        MessagingModule,
        QueueModule,
        DeliveryModule,
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    ds = moduleRef.get(DataSource);
    messaging = moduleRef.get(MessagingService);
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  async function sendToPeter(text: string): Promise<string> {
    const thread = await messaging.createThread(hanah.id, ThreadKind.Direct, [
      peter.handle,
    ]);
    const sent = await messaging.sendMessage(
      hanah.id,
      thread.id,
      text,
      randomUUID(),
    );
    const rows: { id: string }[] = await ds.query(
      `SELECT id FROM queue_entries WHERE message_id = $1`,
      [sent.messageId],
    );
    return rows[0].id;
  }

  async function claimPeter(registration?: string) {
    const res = await http()
      .post('/queue/claim')
      .set(asPeter)
      .send(registration ? { registrationId: registration } : {});
    return res;
  }

  function admissionBody(attempt: Record<string, unknown>, commandId = randomUUID()) {
    return {
      commandId,
      registrationId: attempt.registrationId,
      sessionGeneration: attempt.sessionGeneration,
      routeEpoch: attempt.routeEpoch,
      leaseId: attempt.leaseId,
      payloadDigest: attempt.payloadDigest,
      capabilityVersion: attempt.capabilityVersion,
    };
  }

  function evidenceBody(
    grant: { admissionId: string; binding: Record<string, unknown> },
    overrides: Record<string, unknown> = {},
  ) {
    return {
      evidenceId: randomUUID(),
      kind: 'accepted_to_session',
      admissionId: grant.admissionId,
      commandId: grant.binding.commandId,
      registrationId: grant.binding.registrationId,
      sessionGeneration: grant.binding.sessionGeneration,
      routeEpoch: grant.binding.routeEpoch,
      providerKind: 'codex',
      providerSessionRef: 'sess-opaque-1',
      providerThreadRef: 'thread-opaque-1',
      accountHomeIdentity: 'home-opaque-1',
      payloadDigest: grant.binding.payloadDigest,
      outcomeDetailCode: 'rollout_exact_match',
      sideEffect: 'accepted',
      ...overrides,
    };
  }

  async function claimOneAdmission() {
    const deliveryId = await sendToPeter('s1 case');
    const claim = await claimPeter(registrationId);
    expect(claim.status).toBe(200);
    const entry = claim.body.entries.find(
      (e: { id: string }) => e.id === deliveryId,
    );
    expect(entry?.deliveryAttempt).toBeTruthy();
    return { deliveryId, attempt: entry.deliveryAttempt, batchId: claim.body.batchId };
  }

  async function grantOne() {
    const { deliveryId, attempt, batchId } = await claimOneAdmission();
    const res = await http()
      .post(`/deliveries/${deliveryId}/attempts/${attempt.attemptId}/admission`)
      .set(asNode())
      .send(admissionBody(attempt));
    expect(res.status).toBe(200);
    return { deliveryId, attempt, batchId, grant: res.body };
  }

  it('legacy delivery projects unknown_legacy and claims as before', async () => {
    const deliveryId = await sendToPeter('legacy hello');
    const status = await http().get(`/deliveries/${deliveryId}`).set(admin);
    expect(status.status).toBe(200);
    expect(status.body.evidenceState).toBe('unknown_legacy');
    expect(status.body.routeMode).toBe('legacy');
    const claim = await claimPeter();
    expect(claim.status).toBe(200);
    const entry = claim.body.entries.find(
      (e: { id: string }) => e.id === deliveryId,
    );
    expect(entry.deliveryAttempt).toBeNull();
    await http()
      .post('/queue/ack')
      .set(asPeter)
      .send({ batchId: claim.body.batchId, entryIds: [deliveryId] })
      .expect(200);
  });

  it('provisions node/registration and cutover blocks legacy claim', async () => {
    const node = await http()
      .post('/delivery-nodes')
      .set(admin)
      .send({ name: 'node-1' })
      .expect(201);
    nodeId = node.body.nodeId;
    nodeToken = node.body.token;
    expect(nodeToken.startsWith('kn_')).toBe(true);
    const reg = await http()
      .post('/delivery-registrations')
      .set(admin)
      .send({
        nodeId,
        recipientAgentId: peter.id,
        providerKind: 'codex',
        providerSessionRef: 'sess-opaque-1',
        providerThreadRef: 'thread-opaque-1',
        accountHomeIdentity: 'home-opaque-1',
      })
      .expect(201);
    registrationId = reg.body.registrationId;
    expect(reg.body.sessionGeneration).toBe(1);
    expect(JSON.stringify(reg.body)).not.toContain('sess-opaque-1');
    const route = await http()
      .put(`/delivery-routes/${peter.id}`)
      .set(admin)
      .send({ routeMode: 'admission_required', registrationId })
      .expect(200);
    routeEpoch = route.body.routeEpoch;
    expect(routeEpoch).toBe(1);
    await sendToPeter('cutover case');
    const legacyClaim = await claimPeter();
    expect(legacyClaim.status).toBe(409);
    expect(legacyClaim.body.error.code).toBe('admission_conflict');
    // Agent token is not a node credential.
    const wrongCred = await http()
      .post(`/deliveries/${randomUUID()}/attempts/${randomUUID()}/admission`)
      .set(asPeter)
      .send({});
    expect(wrongCred.status).toBe(401);
    // Node token cannot ACK.
    const nodeAck = await http()
      .post('/queue/ack')
      .set(asNode())
      .send({ batchId: randomUUID(), entryIds: [randomUUID()] });
    expect(nodeAck.status).toBe(401);
  });

  it('admission CAS: grant, same-command replay, other command conflict', async () => {
    const { deliveryId, attempt } = await claimOneAdmission();
    expect(attempt.routeEpoch).toBe(routeEpoch);
    const commandId = randomUUID();
    const url = `/deliveries/${deliveryId}/attempts/${attempt.attemptId}/admission`;
    const grant = await http()
      .post(url)
      .set(asNode())
      .send(admissionBody(attempt, commandId))
      .expect(200);
    expect(grant.body.binding.commandId).toBe(commandId);
    expect(grant.body.idempotentReplay).toBe(false);
    const replay = await http()
      .post(url)
      .set(asNode())
      .send(admissionBody(attempt, commandId))
      .expect(200);
    expect(replay.body.admissionId).toBe(grant.body.admissionId);
    expect(replay.body.idempotentReplay).toBe(true);
    const lookup = await http()
      .get(`${url}?commandId=${commandId}`)
      .set(asNode())
      .expect(200);
    expect(lookup.body.admissionId).toBe(grant.body.admissionId);
    const conflict = await http()
      .post(url)
      .set(asNode())
      .send(admissionBody(attempt));
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('admission_conflict');
    await http()
      .post(`/deliveries/${deliveryId}/attempts/${attempt.attemptId}/evidence`)
      .set(asNode())
      .send(evidenceBody(grant.body))
      .expect(200);
    const status = await http().get(`/deliveries/${deliveryId}`).set(admin);
    expect(status.body.evidenceState).toBe('accepted_to_session');
    expect(status.body.queueState).toBe('claimed'); // accepted != acked
    await ds.query(
      `UPDATE queue_entries SET leased_until = now() - interval '1 second'
        WHERE id = $1`,
      [deliveryId],
    );
    // ACK after accepted receipt settles even past lease expiry.
    const ack = await http()
      .post('/queue/ack')
      .set(asPeter)
      .send({ batchId: attempt.leaseId, entryIds: [deliveryId] })
      .expect(200);
    expect(ack.body.acked).toEqual([deliveryId]);
  });

  it('concurrent admission requests produce exactly one grant', async () => {
    const { deliveryId, attempt } = await claimOneAdmission();
    const url = `/deliveries/${deliveryId}/attempts/${attempt.attemptId}/admission`;
    const [a, b] = await Promise.all([
      http().post(url).set(asNode()).send(admissionBody(attempt)),
      http().post(url).set(asNode()).send(admissionBody(attempt)),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const rows: { n: string }[] = await ds.query(
      `SELECT count(*) AS n FROM delivery_evidence_events
        WHERE delivery_id = $1 AND event_kind = 'admission_granted'`,
      [deliveryId],
    );
    expect(Number(rows[0].n)).toBe(1);
    const winner = a.status === 200 ? a.body : b.body;
    await http()
      .post(`/deliveries/${deliveryId}/attempts/${attempt.attemptId}/evidence`)
      .set(asNode())
      .send(evidenceBody(winner))
      .expect(200);
    await http()
      .post('/queue/ack')
      .set(asPeter)
      .send({ batchId: attempt.leaseId, entryIds: [deliveryId] })
      .expect(200);
  });

  it('receipt exact binding + evidence idempotency/conflict', async () => {
    const { deliveryId, attempt, grant } = await grantOne();
    const url = `/deliveries/${deliveryId}/attempts/${attempt.attemptId}/evidence`;
    const wrongSession = await http()
      .post(url)
      .set(asNode())
      .send(evidenceBody(grant, { providerSessionRef: 'sess-other' }));
    expect(wrongSession.status).toBe(409);
    expect(wrongSession.body.error.code).toBe('receipt_insufficient');
    const weakRefused = await http()
      .post(url)
      .set(asNode())
      .send(
        evidenceBody(grant, {
          kind: 'refused_before_inject',
          sideEffect: 'unknown',
          outcomeDetailCode: 'maybe_sent',
        }),
      );
    expect(weakRefused.status).toBe(409);
    expect(weakRefused.body.error.code).toBe('receipt_insufficient');
    const evidence = evidenceBody(grant);
    const accepted = await http().post(url).set(asNode()).send(evidence);
    expect(accepted.status).toBe(200);
    expect(accepted.body.evidenceState).toBe('accepted_to_session');
    const replay = await http().post(url).set(asNode()).send(evidence);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.serverReceivedAt).toBe(accepted.body.serverReceivedAt);
    const conflict = await http()
      .post(url)
      .set(asNode())
      .send({ ...evidence, outcomeDetailCode: 'different_code' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('evidence_conflict');
    // Contradictory conclusion never overwrites accepted.
    const contradictory = await http()
      .post(url)
      .set(asNode())
      .send(
        evidenceBody(grant, {
          kind: 'refused_before_inject',
          sideEffect: 'none',
          outcomeDetailCode: 'busy',
        }),
      );
    expect(contradictory.status).toBe(409);
    await http()
      .post('/queue/ack')
      .set(asPeter)
      .send({ batchId: attempt.leaseId, entryIds: [deliveryId] })
      .expect(200);
  });

  it('refused_before_inject with proof releases delivery for new attempt', async () => {
    const { deliveryId, attempt, grant } = await grantOne();
    await http()
      .post(`/deliveries/${deliveryId}/attempts/${attempt.attemptId}/evidence`)
      .set(asNode())
      .send(
        evidenceBody(grant, {
          kind: 'refused_before_inject',
          sideEffect: 'none',
          outcomeDetailCode: 'session_busy',
        }),
      )
      .expect(200);
    const status = await http().get(`/deliveries/${deliveryId}`).set(admin);
    expect(status.body.queueState).toBe('pending');
    expect(status.body.evidenceState).toBe('refused_before_inject');
    await ds.query(
      `UPDATE queue_entries SET next_retry_at = now() - interval '1 second'
        WHERE id = $1`,
      [deliveryId],
    );
    const claim = await claimPeter(registrationId);
    const entry = claim.body.entries.find(
      (e: { id: string }) => e.id === deliveryId,
    );
    expect(entry.deliveryAttempt.attemptNo).toBe(attempt.attemptNo + 1);
    const grant2 = await http()
      .post(
        `/deliveries/${deliveryId}/attempts/${entry.deliveryAttempt.attemptId}/admission`,
      )
      .set(asNode())
      .send(admissionBody(entry.deliveryAttempt))
      .expect(200);
    await http()
      .post(
        `/deliveries/${deliveryId}/attempts/${entry.deliveryAttempt.attemptId}/evidence`,
      )
      .set(asNode())
      .send(evidenceBody(grant2.body))
      .expect(200);
    await http()
      .post('/queue/ack')
      .set(asPeter)
      .send({ batchId: claim.body.batchId, entryIds: [deliveryId] })
      .expect(200);
  });

  it('lease expiry after admission -> in_doubt blocks requeue/redeliver', async () => {
    const { deliveryId, attempt } = await grantOne();
    await ds.query(
      `UPDATE queue_entries SET leased_until = now() - interval '1 second'
        WHERE id = $1`,
      [deliveryId],
    );
    await http().post('/queue/requeue-expired').set(asPeter).expect(200);
    const status = await http().get(`/deliveries/${deliveryId}`).set(admin);
    expect(status.body.evidenceState).toBe('in_doubt');
    expect(status.body.queueState).toBe('claimed'); // not requeued
    expect(status.body.hold.attemptId).toBe(attempt.attemptId);
    const holds = await http()
      .get('/delivery-holds?state=in_doubt')
      .set(admin)
      .expect(200);
    expect(
      holds.body.holds.some(
        (h: { deliveryId: string }) => h.deliveryId === deliveryId,
      ),
    ).toBe(true);
    expect(JSON.stringify(holds.body)).not.toContain('sess-opaque-1');
    const redeliver = await http()
      .post(`/deliveries/${deliveryId}/redeliver`)
      .set(admin)
      .send({ reasonCode: 'operator_retry' });
    expect(redeliver.status).toBe(409);
    expect(redeliver.body.error.code).toBe('in_doubt_hold');
    const noAckRisk = await http()
      .post(`/deliveries/${deliveryId}/reconcile`)
      .set(admin)
      .send({ action: 'manual_redeliver', reasonCode: 'operator_retry' });
    expect(noAckRisk.status).toBe(422);
    await http()
      .post(`/deliveries/${deliveryId}/reconcile`)
      .set(admin)
      .send({
        action: 'manual_redeliver',
        reasonCode: 'operator_retry',
        acknowledgeDuplicateRisk: true,
      })
      .expect(200);
    const after = await http().get(`/deliveries/${deliveryId}`).set(admin);
    expect(after.body.queueState).toBe('pending');
    const claim = await claimPeter(registrationId);
    const entry = claim.body.entries.find(
      (e: { id: string }) => e.id === deliveryId,
    );
    expect(entry.deliveryAttempt.attemptNo).toBe(attempt.attemptNo + 1);
    const grant = await http()
      .post(
        `/deliveries/${deliveryId}/attempts/${entry.deliveryAttempt.attemptId}/admission`,
      )
      .set(asNode())
      .send(admissionBody(entry.deliveryAttempt));
    expect(grant.status).toBe(200);
    await http()
      .post(
        `/deliveries/${deliveryId}/attempts/${entry.deliveryAttempt.attemptId}/evidence`,
      )
      .set(asNode())
      .send(evidenceBody(grant.body))
      .expect(200);
    await http()
      .post('/queue/ack')
      .set(asPeter)
      .send({ batchId: claim.body.batchId, entryIds: [deliveryId] })
      .expect(200);
  });

  it('stale epoch/generation and binding mismatch are denied', async () => {
    const { deliveryId, attempt } = await claimOneAdmission();
    const url = `/deliveries/${deliveryId}/attempts/${attempt.attemptId}/admission`;
    const staleEpoch = await http()
      .post(url)
      .set(asNode())
      .send({ ...admissionBody(attempt), routeEpoch: attempt.routeEpoch + 9 });
    expect(staleEpoch.body.error.code).toBe('stale_epoch');
    const staleGen = await http()
      .post(url)
      .set(asNode())
      .send({
        ...admissionBody(attempt),
        sessionGeneration: attempt.sessionGeneration + 9,
      });
    expect(staleGen.body.error.code).toBe('stale_generation');
    const badDigest = await http()
      .post(url)
      .set(asNode())
      .send({ ...admissionBody(attempt), payloadDigest: '0'.repeat(64) });
    expect(badDigest.body.error.code).toBe('binding_mismatch');
    const badCapability = await http()
      .post(url)
      .set(asNode())
      .send({ ...admissionBody(attempt), capabilityVersion: 99 });
    expect(badCapability.body.error.code).toBe('capability_mismatch');
    const status = await http().get(`/deliveries/${deliveryId}`).set(admin);
    expect(status.body.evidenceState).toBe('not_admitted');
    const grant = await http()
      .post(url)
      .set(asNode())
      .send(admissionBody(attempt))
      .expect(200);
    await http()
      .post(`/deliveries/${deliveryId}/attempts/${attempt.attemptId}/evidence`)
      .set(asNode())
      .send(evidenceBody(grant.body))
      .expect(200);
    await http()
      .post('/queue/ack')
      .set(asPeter)
      .send({ batchId: attempt.leaseId, entryIds: [deliveryId] })
      .expect(200);
  });

  it('revoking registration holds admitted attempt in in_doubt', async () => {
    const { deliveryId } = await grantOne();
    await http()
      .post(`/delivery-registrations/${registrationId}/revoke`)
      .set(admin)
      .expect(200);
    const status = await http().get(`/deliveries/${deliveryId}`).set(admin);
    expect(status.body.evidenceState).toBe('in_doubt');
    expect(status.body.hold.reasonCode).toBe('registration_revoked');
    // Operator dead-letters the unresolved hold, then redeliver is
    // allowed only after a new registration + cutover (epoch moves).
    await http()
      .post(`/deliveries/${deliveryId}/reconcile`)
      .set(admin)
      .send({ action: 'dead_letter', reasonCode: 'node_gone' })
      .expect(200);
    const dead = await http().get(`/deliveries/${deliveryId}`).set(admin);
    expect(dead.body.queueState).toBe('dead_letter');
    await http()
      .post(`/deliveries/${deliveryId}/redeliver`)
      .set(admin)
      .send({ reasonCode: 'operator_retry' })
      .expect(200);
    const reg2 = await http()
      .post('/delivery-registrations')
      .set(admin)
      .send({
        nodeId,
        recipientAgentId: peter.id,
        providerKind: 'codex',
        providerSessionRef: 'sess-opaque-2',
        providerThreadRef: 'thread-opaque-1',
        accountHomeIdentity: 'home-opaque-1',
      })
      .expect(201);
    expect(reg2.body.sessionGeneration).toBe(2);
    registrationId = reg2.body.registrationId;
    const route = await http()
      .put(`/delivery-routes/${peter.id}`)
      .set(admin)
      .send({ routeMode: 'admission_required', registrationId })
      .expect(200);
    expect(route.body.routeEpoch).toBe(routeEpoch + 1);
  });

  it('migration down refuses once S1 data exists (replay guard)', async () => {
    const migration = new DeliveryAdmissionEvidence20261229110000();
    const runner = ds.createQueryRunner();
    await expect(migration.down(runner)).rejects.toThrow(/down refused/);
    await runner.release();
  });
});
