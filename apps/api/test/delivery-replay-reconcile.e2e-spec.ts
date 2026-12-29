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
const ADMIN_TOKEN = `kr_${'c'.repeat(64)}`;
const PETER_TOKEN = `kr_${'d'.repeat(64)}`;

// Codex S1 review follow-ups against real PostgreSQL:
// (1) replay/lookup returns the historical grant only with the
//     live inject permission re-checked (lease/revoke/epoch);
// (2) late exact evidence after the original node is revoked is
//     appended by an authorised operator to the old attempt,
//     granting no new rights; the revoked actor stays denied;
// (3) evidence idempotent replay enforces tenant + actor ownership
//     before returning recorded evidence (S-A1).
describe('Delivery replay permission + late-evidence reconcile (integration)', () => {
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
  let sessionRef = 'sess-opaque-1';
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

    const node = await http()
      .post('/delivery-nodes')
      .set(admin)
      .send({ name: 'node-replay' })
      .expect(201);
    nodeId = node.body.nodeId;
    nodeToken = node.body.token;
    registrationId = await createRegistration(sessionRef);
    const route = await http()
      .put(`/delivery-routes/${peter.id}`)
      .set(admin)
      .send({ routeMode: 'admission_required', registrationId })
      .expect(200);
    routeEpoch = route.body.routeEpoch;
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  async function createRegistration(ref: string): Promise<string> {
    const reg = await http()
      .post('/delivery-registrations')
      .set(admin)
      .send({
        nodeId,
        recipientAgentId: peter.id,
        providerKind: 'codex',
        providerSessionRef: ref,
        providerThreadRef: 'thread-opaque-1',
        accountHomeIdentity: 'home-opaque-1',
      })
      .expect(201);
    return reg.body.registrationId;
  }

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

  function admissionBody(attempt: Record<string, unknown>, commandId: string) {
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
      providerSessionRef: sessionRef,
      providerThreadRef: 'thread-opaque-1',
      accountHomeIdentity: 'home-opaque-1',
      payloadDigest: grant.binding.payloadDigest,
      outcomeDetailCode: 'rollout_exact_match',
      sideEffect: 'accepted',
      ...overrides,
    };
  }

  async function grantOne() {
    const deliveryId = await sendToPeter('replay case');
    const claim = await http()
      .post('/queue/claim')
      .set(asPeter)
      .send({ registrationId })
      .expect(200);
    const entry = claim.body.entries.find(
      (e: { id: string }) => e.id === deliveryId,
    );
    const attempt = entry.deliveryAttempt;
    const commandId = randomUUID();
    const url = `/deliveries/${deliveryId}/attempts/${attempt.attemptId}/admission`;
    const grant = await http()
      .post(url)
      .set(asNode())
      .send(admissionBody(attempt, commandId))
      .expect(200);
    return { deliveryId, attempt, commandId, url, grant: grant.body };
  }

  async function ack(deliveryId: string, leaseId: string) {
    await http()
      .post('/queue/ack')
      .set(asPeter)
      .send({ batchId: leaseId, entryIds: [deliveryId] })
      .expect(200);
  }

  it('live replay/lookup carries allowed inject permission', async () => {
    const { attempt, commandId, url, grant } = await grantOne();
    expect(grant.injectPermission.allowed).toBe(true);
    expect(grant.injectPermission.denialCode).toBeNull();
    expect(Date.parse(grant.injectPermission.validUntil)).toBeGreaterThan(
      Date.now(),
    );
    const replay = await http()
      .post(url)
      .set(asNode())
      .send(admissionBody(attempt, commandId))
      .expect(200);
    expect(replay.body.admissionId).toBe(grant.admissionId);
    expect(replay.body.injectPermission.allowed).toBe(true);
    const lookup = await http()
      .get(`${url}?commandId=${commandId}`)
      .set(asNode())
      .expect(200);
    expect(lookup.body.injectPermission.allowed).toBe(true);
    await http()
      .post(`${url.replace('/admission', '/evidence')}`)
      .set(asNode())
      .send(evidenceBody(grant))
      .expect(200);
    await ack(grant.binding.deliveryId, attempt.leaseId);
  });

  it('epoch move and lease expiry deny replay; lookup is historical only', async () => {
    const { deliveryId, attempt, commandId, url, grant } = await grantOne();
    // Simulate an epoch move behind the granted attempt.
    await ds.query(
      `UPDATE delivery_route_ownership SET route_epoch = route_epoch + 1
        WHERE recipient_agent_id = $1`,
      [peter.id],
    );
    const staleLookup = await http()
      .get(`${url}?commandId=${commandId}`)
      .set(asNode())
      .expect(200);
    expect(staleLookup.body.admissionId).toBe(grant.admissionId);
    expect(staleLookup.body.injectPermission).toMatchObject({
      allowed: false,
      denialCode: 'stale_epoch',
      validUntil: null,
    });
    const staleReplay = await http()
      .post(url)
      .set(asNode())
      .send(admissionBody(attempt, commandId));
    expect(staleReplay.status).toBe(409);
    expect(staleReplay.body.error.code).toBe('stale_epoch');
    expect(
      staleReplay.body.error.details.historicalGrant.admissionId,
    ).toBe(grant.admissionId);
    await ds.query(
      `UPDATE delivery_route_ownership SET route_epoch = route_epoch - 1
        WHERE recipient_agent_id = $1`,
      [peter.id],
    );
    // Lease expiry after grant, before any sweep: same separation.
    await ds.query(
      `UPDATE queue_entries SET leased_until = now() - interval '1 second'
        WHERE id = $1`,
      [deliveryId],
    );
    const expiredReplay = await http()
      .post(url)
      .set(asNode())
      .send(admissionBody(attempt, commandId));
    expect(expiredReplay.status).toBe(409);
    expect(expiredReplay.body.error.code).toBe('lease_expired');
    expect(
      expiredReplay.body.error.details.injectPermission.allowed,
    ).toBe(false);
    const expiredLookup = await http()
      .get(`${url}?commandId=${commandId}`)
      .set(asNode())
      .expect(200);
    expect(expiredLookup.body.injectPermission.denialCode).toBe(
      'lease_expired',
    );
    // Operator appends the late exact receipt to the old attempt.
    const reconciled = await http()
      .post(`${url.replace('/admission', '/reconcile-evidence')}`)
      .set(admin)
      .send(evidenceBody(grant))
      .expect(200);
    expect(reconciled.body.actorKind).toBe('operator');
    expect(reconciled.body.evidenceState).toBe('accepted_to_session');
    await ack(deliveryId, attempt.leaseId);
  });

  it('registration revoke denies replay; operator proof-of-none frees retry', async () => {
    const { deliveryId, attempt, commandId, url, grant } = await grantOne();
    await http()
      .post(`/delivery-registrations/${registrationId}/revoke`)
      .set(admin)
      .expect(200);
    const replay = await http()
      .post(url)
      .set(asNode())
      .send(admissionBody(attempt, commandId));
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('in_doubt_hold');
    const lookup = await http()
      .get(`${url}?commandId=${commandId}`)
      .set(asNode())
      .expect(200);
    expect(lookup.body.injectPermission.allowed).toBe(false);
    const reconciled = await http()
      .post(`${url.replace('/admission', '/reconcile-evidence')}`)
      .set(admin)
      .send(
        evidenceBody(grant, {
          kind: 'refused_before_inject',
          sideEffect: 'none',
          outcomeDetailCode: 'session_busy',
        }),
      )
      .expect(200);
    expect(reconciled.body.evidenceState).toBe('refused_before_inject');
    const status = await http().get(`/deliveries/${deliveryId}`).set(admin);
    expect(status.body.queueState).toBe('pending');
    // No new rights were granted: registration stays revoked, epoch
    // unmoved, still exactly one attempt on the delivery.
    const rows: { status: string; epoch: string; attempts: string }[] =
      await ds.query(
        `SELECT r.status, o.route_epoch AS epoch,
                (SELECT count(*) FROM delivery_attempts
                  WHERE delivery_id = $2) AS attempts
           FROM delivery_registrations r, delivery_route_ownership o
          WHERE r.id = $1 AND o.recipient_agent_id = $3`,
        [registrationId, deliveryId, peter.id],
      );
    expect(rows[0].status).toBe('revoked');
    expect(Number(rows[0].epoch)).toBe(routeEpoch);
    expect(Number(rows[0].attempts)).toBe(1);
    // Restore a live route and settle the pending delivery.
    sessionRef = 'sess-opaque-2';
    registrationId = await createRegistration(sessionRef);
    const route = await http()
      .put(`/delivery-routes/${peter.id}`)
      .set(admin)
      .send({ routeMode: 'admission_required', registrationId })
      .expect(200);
    routeEpoch = route.body.routeEpoch;
    await ds.query(
      `UPDATE queue_entries SET next_retry_at = now() - interval '1 second'
        WHERE id = $1`,
      [deliveryId],
    );
    const claim = await http()
      .post('/queue/claim')
      .set(asPeter)
      .send({ registrationId })
      .expect(200);
    const entry = claim.body.entries.find(
      (e: { id: string }) => e.id === deliveryId,
    );
    const attempt2 = entry.deliveryAttempt;
    const grant2 = await http()
      .post(`/deliveries/${deliveryId}/attempts/${attempt2.attemptId}/admission`)
      .set(asNode())
      .send(admissionBody(attempt2, randomUUID()))
      .expect(200);
    await http()
      .post(`/deliveries/${deliveryId}/attempts/${attempt2.attemptId}/evidence`)
      .set(asNode())
      .send(evidenceBody(grant2.body))
      .expect(200);
    await ack(deliveryId, attempt2.leaseId);
  });

  it('evidence replay enforces actor ownership before idempotency (S-A1)', async () => {
    const unrelated = await http()
      .post('/delivery-nodes')
      .set(admin)
      .send({ name: 'node-unrelated' })
      .expect(201);
    const asUnrelated = { Authorization: `Bearer ${unrelated.body.token}` };
    // Other-tenant admin + node, seeded directly (no cross-tenant API).
    const otherTenant = '00000000-0000-4000-8000-000000000002';
    // FK_agents_tenant: the second tenant needs its organization row
    // first (migrations seed only the default tenant).
    await ds.query(
      `INSERT INTO organizations (id, name, slug) VALUES ($1, 'Org B', 'org-b')`,
      [otherTenant],
    );
    const otherAdminToken = `kr_${'e'.repeat(64)}`;
    const otherAgent = await ds
      .getRepository(Agent)
      .save(
        ds
          .getRepository(Agent)
          .create({ tenantId: otherTenant, handle: 'other-admin' }),
      );
    await ds.getRepository(AgentToken).save(
      ds.getRepository(AgentToken).create({
        tenantId: otherTenant,
        agentId: otherAgent.id,
        tokenHash: hashAgentToken(otherAdminToken),
        tokenPrefix: otherAdminToken.slice(0, 10),
        scope: TokenScope.Admin,
      }),
    );
    const otherAdmin = { Authorization: `Bearer ${otherAdminToken}` };
    const otherNode = await http()
      .post('/delivery-nodes')
      .set(otherAdmin)
      .send({ name: 'node-other-tenant' })
      .expect(201);
    const asOtherNode = { Authorization: `Bearer ${otherNode.body.token}` };

    const { deliveryId, attempt, url, grant } = await grantOne();
    const evidenceUrl = url.replace('/admission', '/evidence');
    const reconcileUrl = url.replace('/admission', '/reconcile-evidence');
    const evidence = evidenceBody(grant);
    // Unrelated same-tenant node: denied on first submission.
    const first = await http()
      .post(evidenceUrl)
      .set(asUnrelated)
      .send(evidence);
    expect(first.status).toBe(409);
    expect(first.body.error.code).toBe('receipt_insufficient');
    expect(first.body.error.details.mismatches).toContain('node');
    // Owning node records it; owning + operator replay succeed.
    await http().post(evidenceUrl).set(asNode()).send(evidence).expect(200);
    const ownerReplay = await http()
      .post(evidenceUrl)
      .set(asNode())
      .send(evidence)
      .expect(200);
    expect(ownerReplay.body).toMatchObject({
      idempotentReplay: true,
      actorKind: 'node',
    });
    const operatorReplay = await http()
      .post(reconcileUrl)
      .set(admin)
      .send(evidence)
      .expect(200);
    expect(operatorReplay.body.idempotentReplay).toBe(true);
    // Unrelated replay of recorded evidence is still denied, exact
    // or changed — never a replay success or a conflict oracle.
    for (const body of [
      evidence,
      { ...evidence, outcomeDetailCode: 'different_code' },
    ]) {
      const denied = await http()
        .post(evidenceUrl)
        .set(asUnrelated)
        .send(body);
      expect(denied.status).toBe(409);
      expect(denied.body.error.code).toBe('receipt_insufficient');
    }
    // Changed payload from authorised actors conflicts, no overwrite.
    for (const [path, headers] of [
      [evidenceUrl, asNode()],
      [reconcileUrl, admin],
    ] as const) {
      const changed = await http()
        .post(path)
        .set(headers)
        .send({ ...evidence, outcomeDetailCode: 'different_code' });
      expect(changed.status).toBe(409);
      expect(changed.body.error.code).toBe('evidence_conflict');
    }
    // Different tenant: node and operator both see not-found.
    await http().post(evidenceUrl).set(asOtherNode).send(evidence).expect(404);
    await http().post(reconcileUrl).set(otherAdmin).send(evidence).expect(404);
    // Revoked unrelated node: the guard denies replay outright.
    await http()
      .post(`/delivery-nodes/${unrelated.body.nodeId}/revoke`)
      .set(admin)
      .expect(200);
    await http().post(evidenceUrl).set(asUnrelated).send(evidence).expect(403);
    await ack(deliveryId, attempt.leaseId);
  });

  it('node revoke: revoked actor denied, operator appends late evidence', async () => {
    const { deliveryId, attempt, commandId, url, grant } = await grantOne();
    await http().post(`/delivery-nodes/${nodeId}/revoke`).set(admin).expect(200);
    const status = await http().get(`/deliveries/${deliveryId}`).set(admin);
    expect(status.body.evidenceState).toBe('in_doubt');
    // Revoked node: no lookup, no evidence, no reconcile path.
    await http().get(`${url}?commandId=${commandId}`).set(asNode()).expect(403);
    await http()
      .post(`${url.replace('/admission', '/evidence')}`)
      .set(asNode())
      .send(evidenceBody(grant))
      .expect(403);
    await http()
      .post(`${url.replace('/admission', '/reconcile-evidence')}`)
      .set(asNode())
      .send(evidenceBody(grant))
      .expect(401);
    // Messaging-scope agent is not an authorised reconciler.
    await http()
      .post(`${url.replace('/admission', '/reconcile-evidence')}`)
      .set(asPeter)
      .send(evidenceBody(grant))
      .expect(403);
    // Wrong exact binding is still refused for the operator.
    const wrong = await http()
      .post(`${url.replace('/admission', '/reconcile-evidence')}`)
      .set(admin)
      .send(evidenceBody(grant, { providerSessionRef: 'sess-other' }));
    expect(wrong.status).toBe(409);
    expect(wrong.body.error.code).toBe('receipt_insufficient');
    // Authorised operator appends the late exact receipt.
    const evidence = evidenceBody(grant);
    const reconciled = await http()
      .post(`${url.replace('/admission', '/reconcile-evidence')}`)
      .set(admin)
      .send(evidence)
      .expect(200);
    expect(reconciled.body).toMatchObject({
      actorKind: 'operator',
      evidenceState: 'accepted_to_session',
      idempotentReplay: false,
    });
    const replay = await http()
      .post(`${url.replace('/admission', '/reconcile-evidence')}`)
      .set(admin)
      .send(evidence)
      .expect(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.actorKind).toBe('operator');
    // Revoked owning node cannot replay the recorded evidence either.
    await http()
      .post(`${url.replace('/admission', '/evidence')}`)
      .set(asNode())
      .send(evidence)
      .expect(403);
    // Contradictory conclusion never overwrites.
    const contradictory = await http()
      .post(`${url.replace('/admission', '/reconcile-evidence')}`)
      .set(admin)
      .send(
        evidenceBody(grant, {
          kind: 'refused_before_inject',
          sideEffect: 'none',
          outcomeDetailCode: 'busy',
        }),
      );
    expect(contradictory.status).toBe(409);
    // Nothing was revived or re-granted.
    const rows: Record<string, string>[] = await ds.query(
      `SELECT n.status AS node_status, r.status AS reg_status,
              o.route_epoch AS epoch, a.admission_id,
              (SELECT count(*) FROM delivery_attempts
                WHERE delivery_id = $3) AS attempts,
              (SELECT count(*) FROM delivery_evidence_events
                WHERE delivery_id = $3
                  AND event_kind = 'admission_granted') AS grants
         FROM delivery_nodes n, delivery_registrations r,
              delivery_route_ownership o, delivery_attempts a
        WHERE n.id = $1 AND r.id = $2
          AND o.recipient_agent_id = $4 AND a.id = $5`,
      [nodeId, registrationId, deliveryId, peter.id, attempt.attemptId],
    );
    expect(rows[0].node_status).toBe('revoked');
    expect(rows[0].reg_status).toBe('revoked');
    expect(Number(rows[0].epoch)).toBe(routeEpoch);
    expect(rows[0].admission_id).toBe(grant.admissionId);
    expect(Number(rows[0].attempts)).toBe(1);
    expect(Number(rows[0].grants)).toBe(1);
    const events: { actor_kind: string }[] = await ds.query(
      `SELECT actor_kind FROM delivery_evidence_events
        WHERE attempt_id = $1 AND evidence_id = $2`,
      [attempt.attemptId, evidence.evidenceId],
    );
    expect(events[0].actor_kind).toBe('operator');
    await ack(deliveryId, attempt.leaseId);
  });
});
