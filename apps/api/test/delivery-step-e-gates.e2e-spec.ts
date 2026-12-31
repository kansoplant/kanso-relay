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
import { ThreadKind } from '../src/database/entities/thread.entity';
import { StepEServerGates20261231170000 } from '../src/database/migrations/20261231170000-StepEServerGates';
import { commandIdFor } from '../src/delivery/delivery-disposition.types';
import { DeliveryModule } from '../src/delivery/delivery.module';
import { MessagingModule } from '../src/messaging/messaging.module';
import { MessagingService } from '../src/messaging/messaging.service';
import { QueueModule } from '../src/queue/queue.module';
import {
  TEST_ENTITIES,
  dropTestDb,
  resetTestDb,
  testDbOptions,
} from './test-db';
import { restoreTestEnv } from './test-env';

process.env.MASTER_KEY = randomBytes(32).toString('hex');
const TENANT = '00000000-0000-4000-8000-000000000001';
const ADMIN_TOKEN = 'kv_admin_step_e_gates_test_token_0001';
const PETER_TOKEN = 'kv_peter_step_e_gates_test_token_0001';
const ANCHOR_HASH = 'b'.repeat(64);

// Step E server gates (ADR-0046) against real PostgreSQL: defer /
// disposition-confirm / outstanding-check, G4 ack fields, G5
// provenance, P10 route CAS. Simulated data only.
describe('Delivery Step E server gates (integration)', () => {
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
  let anchorSeq = 0;

  const http = () => request(app.getHttpServer());
  const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
  const asPeter = { Authorization: `Bearer ${PETER_TOKEN}` };
  const asNode = () => ({ Authorization: `Bearer ${nodeToken}` });
  const anchor = (seq: number, hash = ANCHOR_HASH, journalId = 'journal-1') =>
    ({ journalId, lastSeq: seq, lastHash: hash });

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
        tenantId: TENANT, agentId: hanah.id,
        tokenHash: hashAgentToken(ADMIN_TOKEN),
        tokenPrefix: ADMIN_TOKEN.slice(0, 10), scope: TokenScope.Admin,
      }),
      tokenRepo.create({
        tenantId: TENANT, agentId: peter.id,
        tokenHash: hashAgentToken(PETER_TOKEN),
        tokenPrefix: PETER_TOKEN.slice(0, 10), scope: TokenScope.Messaging,
      }),
    ]);
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres', ...testDbOptions(),
          entities: TEST_ENTITIES, synchronize: false,
        } as never),
        CryptoModule, MessagingModule, QueueModule, DeliveryModule,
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
      hanah.id, thread.id, text, randomUUID(),
    );
    const rows: { id: string }[] = await ds.query(
      `SELECT id FROM queue_entries WHERE message_id = $1`, [sent.messageId],
    );
    return rows[0].id;
  }

  async function claim(limit = 1) {
    const res = await http().post('/queue/claim').set(asPeter)
      .send({ registrationId, limit });
    expect(res.status).toBe(200);
    return res.body;
  }

  // Released entries from earlier cases stay pending with a retry
  // time; park them far out so FIFO claim returns only the target.
  async function parkPending(exceptIds: string[]) {
    await ds.query(
      `UPDATE queue_entries
          SET next_retry_at = now() + interval '1 hour'
        WHERE recipient_agent_id = $1 AND status = 'pending'
          AND NOT (id = ANY($2::uuid[]))`,
      [peter.id, exceptIds],
    );
  }

  async function claimOne() {
    const deliveryId = await sendToPeter('step-e case');
    await parkPending([deliveryId]);
    const body = await claim(1);
    const entry = body.entries.find(
      (e: { id: string }) => e.id === deliveryId,
    );
    expect(entry?.deliveryAttempt).toBeTruthy();
    return { deliveryId, attempt: entry.deliveryAttempt, batchId: body.batchId };
  }

  const binding = (attempt: Record<string, string | number>) => ({
    commandId: commandIdFor(registrationId, attempt.attemptId as string),
    registrationId,
    claimLeaseId: attempt.leaseId as string,
  });

  async function admit(
    deliveryId: string,
    attempt: Record<string, string | number>,
  ) {
    anchorSeq += 1;
    const res = await http()
      .post(`/deliveries/${deliveryId}/attempts/${attempt.attemptId}/admission`)
      .set(asNode())
      .send({
        commandId: commandIdFor(registrationId, attempt.attemptId as string),
        registrationId,
        sessionGeneration: attempt.sessionGeneration,
        routeEpoch: attempt.routeEpoch,
        leaseId: attempt.leaseId,
        payloadDigest: attempt.payloadDigest,
        capabilityVersion: attempt.capabilityVersion,
        journalAnchor: anchor(anchorSeq),
      });
    expect(res.status).toBe(200);
    return res.body;
  }

  function evidence(
    grant: { admissionId: string; binding: Record<string, string> },
    overrides: Record<string, unknown> = {},
  ) {
    return {
      evidenceId: `ev:${grant.binding.commandId}`,
      kind: 'accepted_to_session',
      admissionId: grant.admissionId,
      commandId: grant.binding.commandId,
      registrationId,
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

  async function queueRow(deliveryId: string) {
    const rows = await ds.query(
      `SELECT status, attempt_count, next_retry_at, batch_id, acked_at
         FROM queue_entries WHERE id = $1`, [deliveryId],
    );
    return rows[0];
  }

  async function outstanding(seq: number, hash?: string, journalId?: string) {
    return http().post('/node/outstanding-check').set(asNode())
      .send({ registrationId, journalAnchor: anchor(seq, hash, journalId) });
  }

  it('provisions with generation/hashes and CAS cutover from epoch 0', async () => {
    const node = await http().post('/delivery-nodes').set(admin)
      .send({ name: 'node-step-e' }).expect(201);
    nodeId = node.body.nodeId;
    nodeToken = node.body.token;
    const reg = await http().post('/delivery-registrations').set(admin)
      .send({
        nodeId, recipientAgentId: peter.id, providerKind: 'codex',
        providerSessionRef: 'sess-opaque-1',
        providerThreadRef: 'thread-opaque-1',
        accountHomeIdentity: 'home-opaque-1',
      }).expect(201);
    registrationId = reg.body.registrationId;
    expect(reg.body.registrationGeneration).toBe(1);
    expect(reg.body.accountHomeIdentityHash).toMatch(/^[0-9a-f]{64}$/);
    expect(reg.body.providerThreadRefHash).toMatch(/^[0-9a-f]{64}$/);
    const wrong = await http().put(`/delivery-routes/${peter.id}`).set(admin)
      .send({
        routeMode: 'admission_required', registrationId, expectedEpoch: 5,
      });
    expect(wrong.status).toBe(409);
    expect(wrong.body.error.code).toBe('route_epoch_mismatch');
    const route = await http().put(`/delivery-routes/${peter.id}`).set(admin)
      .send({
        routeMode: 'admission_required', registrationId, expectedEpoch: 0,
      }).expect(200);
    expect(route.body).toMatchObject({
      routeEpoch: 1, fromRouteEpoch: 0, expectedEpoch: 0,
      fromRouteMode: 'legacy',
    });
  });

  it('G5 provenance on claim+grant, G4 ack fields through ACK', async () => {
    const { deliveryId, attempt, batchId } = await claimOne();
    expect(attempt).toMatchObject({
      deliveryId, nodeId, registrationId, registrationGeneration: 1,
      commandId: commandIdFor(registrationId, attempt.attemptId as string),
    });
    expect(attempt.messageId).toBeTruthy();
    expect(attempt.accountHomeIdentityHash).toMatch(/^[0-9a-f]{64}$/);
    expect(attempt.providerThreadRefHash).toMatch(/^[0-9a-f]{64}$/);
    const grant = await admit(deliveryId, attempt);
    expect(grant.binding).toMatchObject({
      messageId: attempt.messageId, deliveryId, nodeId,
      registrationGeneration: 1,
      accountHomeIdentityHash: attempt.accountHomeIdentityHash,
      providerThreadRefHash: attempt.providerThreadRefHash,
    });
    const before = await http()
      .get(`/deliveries/${deliveryId}/ack-status`).set(asPeter).expect(200);
    expect(before.body).toMatchObject({
      deliveryId, queueState: 'claimed', batchId, ackedAt: null,
      attemptEvidenceState: 'admitted',
    });
    await http()
      .post(`/deliveries/${deliveryId}/attempts/${attempt.attemptId}/evidence`)
      .set(asNode()).send(evidence(grant)).expect(200);
    await http().post('/queue/ack').set(asPeter)
      .send({ batchId, entryIds: [deliveryId] }).expect(200);
    const after = await http()
      .get(`/deliveries/${deliveryId}/ack-status`).set(asPeter).expect(200);
    expect(after.body.queueState).toBe('acked');
    expect(after.body.batchId).toBe(batchId);
    expect(after.body.ackedAt).toBeTruthy();
    expect(after.body.attemptEvidenceState).toBe('accepted_to_session');
    const view = await http().get(`/deliveries/${deliveryId}`)
      .set(admin).expect(200);
    expect(view.body.batchId).toBe(batchId);
    expect(view.body.attemptEvidenceState).toBe('accepted_to_session');
  });

  it('defer releases pending and restores attempt_count exactly once', async () => {
    const { deliveryId, attempt } = await claimOne();
    expect((await queueRow(deliveryId)).attempt_count).toBe(1);
    const url = `/deliveries/${deliveryId}/attempts/${attempt.attemptId}/defer`;
    const body = {
      ...binding(attempt), reason: 'busy', notBeforeMs: 60_000,
      provenNotSubmitted: true, proofOutcome: 'waiting_before_accept',
      reasonCode: 'thread_busy',
    };
    const [res, concurrent] = await Promise.all([
      http().post(url).set(asNode()).send(body),
      http().post(url).set(asNode()).send(body),
    ]);
    expect([res.status, concurrent.status]).toEqual([200, 200]);
    expect(
      [res.body.idempotentReplay, concurrent.body.idempotentReplay].sort(),
    ).toEqual([false, true]);
    expect(res.body).toMatchObject({
      deliveryId, attemptId: attempt.attemptId,
      commandId: body.commandId, registrationId,
      claimLeaseId: attempt.leaseId as string, disposition: 'deferred',
      queueState: 'pending', attemptCountRestored: true,
    });
    expect(res.body.nextRetryAt).toBeTruthy();
    const row = await queueRow(deliveryId);
    expect(row.status).toBe('pending');
    expect(row.attempt_count).toBe(0);
    expect(new Date(row.next_retry_at).getTime())
      .toBeGreaterThan(Date.now() + 30_000);
    const replay = await http().post(url).set(asNode()).send(body).expect(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.nextRetryAt).toBe(res.body.nextRetryAt);
    expect((await queueRow(deliveryId)).attempt_count).toBe(0);
    const conflict = await http().post(url).set(asNode())
      .send({ ...body, notBeforeMs: 1_000 });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('disposition_conflict');
    const cross = await http()
      .post(`/deliveries/${deliveryId}/attempts/${attempt.attemptId}/disposition-confirm`)
      .set(asNode())
      .send({ ...binding(attempt), disposition: 'deferred', reasonCode: 'busy' })
      .expect(200);
    expect(cross.body.idempotentReplay).toBe(true);
    expect((await queueRow(deliveryId)).attempt_count).toBe(0);
  });

  it('defer without proof 422, wrong command binding_mismatch, then abort confirm', async () => {
    const { deliveryId, attempt } = await claimOne();
    const deferUrl =
      `/deliveries/${deliveryId}/attempts/${attempt.attemptId}/defer`;
    const noProof = await http().post(deferUrl).set(asNode()).send({
      ...binding(attempt), reason: 'busy', notBeforeMs: 0,
      injectStarted: false,
    });
    expect(noProof.status).toBe(422);
    const wrongCommand = await http().post(deferUrl).set(asNode()).send({
      ...binding(attempt), commandId: randomUUID(), reason: 'busy',
      notBeforeMs: 0, provenNotSubmitted: true,
      proofOutcome: 'waiting_before_accept', reasonCode: 'thread_busy',
    });
    expect(wrongCommand.status).toBe(409);
    expect(wrongCommand.body.error.code).toBe('binding_mismatch');
    const confirmUrl =
      `/deliveries/${deliveryId}/attempts/${attempt.attemptId}/disposition-confirm`;
    const body = {
      ...binding(attempt),
      disposition: 'aborted_before_effect', reasonCode: 'gate_refused',
    };
    const res = await http().post(confirmUrl).set(asNode())
      .send(body).expect(200);
    expect(res.body).toMatchObject({
      disposition: 'aborted_before_effect', queueState: 'pending',
      attemptCountRestored: false, idempotentReplay: false,
    });
    const row = await queueRow(deliveryId);
    expect(row.status).toBe('pending');
    expect(row.attempt_count).toBe(1);
    expect(new Date(row.next_retry_at).getTime()).toBeGreaterThan(Date.now());
    const replay = await http().post(confirmUrl).set(asNode())
      .send(body).expect(200);
    expect(replay.body.idempotentReplay).toBe(true);
    const other = await http().post(confirmUrl).set(asNode()).send({
      ...binding(attempt), disposition: 'denied', reasonCode: 'late',
    });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe('disposition_conflict');
  });

  it('denied confirm keeps claimed, blocks handback, lease expiry clears', async () => {
    const { deliveryId, attempt } = await claimOne();
    const res = await http()
      .post(`/deliveries/${deliveryId}/attempts/${attempt.attemptId}/disposition-confirm`)
      .set(asNode())
      .send({
        ...binding(attempt), disposition: 'denied',
        reasonCode: 'admission_denied',
      }).expect(200);
    expect(res.body).toMatchObject({
      disposition: 'denied', queueState: 'claimed',
    });
    expect((await queueRow(deliveryId)).status).toBe('claimed');
    anchorSeq += 1;
    const check = await outstanding(anchorSeq).then((r) => r);
    expect(check.status).toBe(200);
    expect(check.body.provenance).toMatchObject({
      nodeId, registrationId, registrationGeneration: 1, routeEpoch: 1,
    });
    expect(check.body.provenance.accountHomeIdentityHash)
      .toMatch(/^[0-9a-f]{64}$/);
    expect(check.body.provenance.providerThreadRefHash)
      .toMatch(/^[0-9a-f]{64}$/);
    expect(check.body.attempts).toEqual([
      expect.objectContaining({
        deliveryId, attemptId: attempt.attemptId,
        state: 'canonical_pending',
      }),
    ]);
    const handback = await http().put(`/delivery-routes/${peter.id}`)
      .set(admin).send({ routeMode: 'legacy', expectedEpoch: 1 });
    expect(handback.status).toBe(409);
    expect(handback.body.error.code).toBe('in_doubt_hold');
    await ds.query(
      `UPDATE queue_entries SET leased_until = now() - interval '1 second'
        WHERE id = $1`, [deliveryId],
    );
    await parkPending([]);
    await claim(1);
    expect((await queueRow(deliveryId)).status).toBe('pending');
    anchorSeq += 1;
    const cleared = await outstanding(anchorSeq);
    expect(cleared.body.outstanding).toBe(0);
    expect(cleared.body.attempts).toEqual([]);
    expect(cleared.body).toMatchObject({
      registrationId, requestCursor: null, nextCursor: null,
      continuityAnchor: anchor(anchorSeq),
    });
    expect(cleared.body.providerThreadRefHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('proven_not_submitted confirm after admission; evidence race refuses confirm', async () => {
    const first = await claimOne();
    const firstGrant = await admit(first.deliveryId, first.attempt);
    const res = await http()
      .post(`/deliveries/${first.deliveryId}/attempts/${first.attempt.attemptId}/disposition-confirm`)
      .set(asNode())
      .send({
        ...binding(first.attempt), disposition: 'proven_not_submitted',
        reasonCode: 'wrapper_refused',
      }).expect(200);
    expect(res.body.queueState).toBe('pending');
    const lateEvidence = await http()
      .post(`/deliveries/${first.deliveryId}/attempts/${first.attempt.attemptId}/evidence`)
      .set(asNode()).send(evidence(firstGrant));
    expect(lateEvidence.status).toBe(409);
    expect(lateEvidence.body.error.code).toBe('evidence_conflict');

    const second = await claimOne();
    const grant = await admit(second.deliveryId, second.attempt);
    await http()
      .post(`/deliveries/${second.deliveryId}/attempts/${second.attempt.attemptId}/evidence`)
      .set(asNode()).send(evidence(grant)).expect(200);
    const confirm = await http()
      .post(`/deliveries/${second.deliveryId}/attempts/${second.attempt.attemptId}/disposition-confirm`)
      .set(asNode())
      .send({
        ...binding(second.attempt), disposition: 'proven_not_submitted',
        reasonCode: 'too_late',
      });
    expect(confirm.status).toBe(409);
    expect(confirm.body.error.code).toBe('disposition_conflict');
    await http().post('/queue/ack').set(asPeter)
      .send({ batchId: second.batchId, entryIds: [second.deliveryId] })
      .expect(200);
  });

  it('outstanding projects four states and anchor never regresses', async () => {
    const ids = await Promise.all([
      sendToPeter('out-a'), sendToPeter('out-b'),
      sendToPeter('out-c'), sendToPeter('out-d'),
    ]);
    await parkPending(ids);
    const body = await claim(4);
    const byId = new Map<string, Record<string, string | number>>(
      body.entries.map(
        (e: { id: string; deliveryAttempt: Record<string, string | number> }) =>
          [e.id, e.deliveryAttempt],
      ),
    );
    const [a, b, c, d] = ids.map((id) => byId.get(id) as Record<string, string | number>);
    await admit(ids[0], a);
    const grantB = await admit(ids[1], b);
    await http()
      .post(`/deliveries/${ids[1]}/attempts/${b.attemptId}/evidence`)
      .set(asNode())
      .send(evidence(grantB, {
        kind: 'in_doubt_report', sideEffect: 'unknown',
        outcomeDetailCode: 'outcome_unknown',
      })).expect(200);
    const grantD = await admit(ids[3], d);
    await http()
      .post(`/deliveries/${ids[3]}/attempts/${d.attemptId}/evidence`)
      .set(asNode()).send(evidence(grantD)).expect(200);

    anchorSeq += 1;
    const check = await outstanding(anchorSeq);
    expect(check.status).toBe(200);
    const states = Object.fromEntries(check.body.attempts.map(
      (x: { deliveryId: string; state: string }) => [x.deliveryId, x.state],
    ));
    expect(states).toEqual({
      [ids[0]]: 'admitted',
      [ids[1]]: 'in_doubt',
      [ids[2]]: 'canonical_pending',
      [ids[3]]: 'ack_pending',
    });
    for (const attempt of check.body.attempts) {
      expect(attempt.commandId).toBe(
        commandIdFor(registrationId, attempt.attemptId),
      );
    }
    const regress = await outstanding(anchorSeq - 1);
    expect(regress.status).toBe(409);
    expect(regress.body.error.code).toBe('outstanding_conflict');
    const fork = await outstanding(anchorSeq, 'c'.repeat(64));
    expect(fork.status).toBe(409);
    const otherJournal = await outstanding(anchorSeq + 1, ANCHOR_HASH, 'journal-2');
    expect(otherJournal.status).toBe(409);

    // Clean the lane: defer admitted, reconcile in_doubt with
    // proof of no submit, confirm the claimed one, ACK accepted.
    await http()
      .post(`/deliveries/${ids[0]}/attempts/${a.attemptId}/defer`)
      .set(asNode())
      .send({
        ...binding(a), reason: 'not_ready', notBeforeMs: 60_000,
        provenNotSubmitted: true,
        proofOutcome: 'waiting_before_accept', reasonCode: 'not_ready',
      }).expect(200);
    await http()
      .post(`/deliveries/${ids[1]}/attempts/${b.attemptId}/evidence`)
      .set(asNode())
      .send(evidence(grantB, {
        evidenceId: `ev2:${grantB.binding.commandId}`,
        kind: 'refused_before_inject', sideEffect: 'none',
        outcomeDetailCode: 'proven_no_submit',
      })).expect(200);
    await http()
      .post(`/deliveries/${ids[2]}/attempts/${c.attemptId}/disposition-confirm`)
      .set(asNode())
      .send({
        ...binding(c), disposition: 'proven_not_submitted',
        reasonCode: 'gate_refused',
      }).expect(200);
    await http().post('/queue/ack').set(asPeter)
      .send({ batchId: body.batchId, entryIds: [ids[3]] }).expect(200);
    anchorSeq += 1;
    const cleared = await outstanding(anchorSeq);
    expect(cleared.body.outstanding).toBe(0);
  });

  it('concurrent cutover CAS: exactly one wins, audit from/to/expected', async () => {
    const put = () => http().put(`/delivery-routes/${peter.id}`).set(admin)
      .send({ routeMode: 'legacy', expectedEpoch: 1 });
    const [x, y] = await Promise.all([put(), put()]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    const loser = x.status === 409 ? x : y;
    expect(loser.body.error.code).toBe('route_epoch_mismatch');
    const rows = await ds.query(
      `SELECT metadata FROM audit_logs
        WHERE action = 'delivery.route_cutover'
        ORDER BY created_at DESC LIMIT 1`,
    );
    expect(rows[0].metadata).toMatchObject({
      fromRouteMode: 'admission_required', fromRouteEpoch: 1,
      toRouteMode: 'legacy', toRouteEpoch: 2, expectedEpoch: 1,
    });
    const back = await http().put(`/delivery-routes/${peter.id}`).set(admin)
      .send({
        routeMode: 'admission_required', registrationId, expectedEpoch: 2,
      }).expect(200);
    expect(back.body.routeEpoch).toBe(3);
  });

  it('migration down/up on the scratch database', async () => {
    const migration = new StepEServerGates20261231170000();
    const runner = ds.createQueryRunner();
    try {
      await migration.down(runner);
      const gone = await ds.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = 'delivery_attempts'
            AND column_name = 'disposition'`,
      );
      expect(gone).toEqual([]);
      await migration.up(runner);
      const back = await ds.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = 'delivery_registrations'
            AND column_name IN ('registration_generation', 'journal_id')`,
      );
      expect(back).toHaveLength(2);
    } finally {
      await runner.release();
    }
  });
});
