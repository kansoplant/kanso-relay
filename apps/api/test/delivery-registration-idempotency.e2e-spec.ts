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
import { RegistrationLaunchIdempotency20270101120000 } from '../src/database/migrations/20270101120000-RegistrationLaunchIdempotency';
import { DeliveryModule } from '../src/delivery/delivery.module';
import { MessagingModule } from '../src/messaging/messaging.module';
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
const ADMIN_TOKEN = 'admin-token-registration-idempotency-0001';

// Registration launchId idempotency (ADR-0048) against real
// PostgreSQL: crash-after-commit/lost-response replay, concurrent
// identical requests settling to one row, changed-payload
// conflict, scope isolation, legacy no-launchId behaviour.
// Simulated data only.
describe('Delivery registration launchId idempotency (integration)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let app: INestApplication;
  let ds: DataSource;
  let peter: Agent;
  let other: Agent;
  let nodeId: string;
  let node2Id: string;

  const http = () => request(app.getHttpServer());
  const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };
  const body = (overrides: Record<string, unknown> = {}) => ({
    nodeId,
    recipientAgentId: peter.id,
    providerKind: 'codex',
    providerSessionRef: 'sess-opaque-1',
    providerThreadRef: 'thread-opaque-1',
    accountHomeIdentity: 'home-opaque-1',
    ...overrides,
  });
  const create = (overrides: Record<string, unknown> = {}) =>
    http().post('/delivery-registrations').set(admin).send(body(overrides));
  const launchRows = async (launchId: string) =>
    ds.query(
      `SELECT id, status, session_generation, registration_generation
         FROM delivery_registrations WHERE launch_id = $1`,
      [launchId],
    );
  const auditActions = async (registrationId: string) =>
    (
      await ds.query(
        `SELECT action, metadata FROM audit_logs
          WHERE target_id = $1 ORDER BY created_at, id`,
        [registrationId],
      )
    ).map((r: { action: string }) => r.action);

  beforeAll(async () => {
    seedDs = await resetTestDb();
    const agentRepo = seedDs.getRepository(Agent);
    const [hanah, p, o] = await agentRepo.save([
      agentRepo.create({ tenantId: TENANT, handle: 'muse-hanah' }),
      agentRepo.create({ tenantId: TENANT, handle: 'muse-peter' }),
      agentRepo.create({ tenantId: TENANT, handle: 'muse-other' }),
    ]);
    peter = p;
    other = o;
    const tokenRepo = seedDs.getRepository(AgentToken);
    await tokenRepo.save(
      tokenRepo.create({
        tenantId: TENANT,
        agentId: hanah.id,
        tokenHash: hashAgentToken(ADMIN_TOKEN),
        tokenPrefix: ADMIN_TOKEN.slice(0, 10),
        scope: TokenScope.Admin,
      }),
    );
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
    nodeId = (
      await http()
        .post('/delivery-nodes')
        .set(admin)
        .send({ name: 'node-launch-1' })
        .expect(201)
    ).body.nodeId;
    node2Id = (
      await http()
        .post('/delivery-nodes')
        .set(admin)
        .send({ name: 'node-launch-2' })
        .expect(201)
    ).body.nodeId;
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  it('legacy create without launchId is unchanged (fresh row each time)', async () => {
    const first = await create().expect(201);
    expect(first.body.launchId).toBeNull();
    expect(first.body.idempotentReplay).toBe(false);
    expect(first.body.sessionGeneration).toBe(1);
    const second = await create().expect(201);
    expect(second.body.registrationId).not.toBe(first.body.registrationId);
    expect(second.body.sessionGeneration).toBe(2);
    expect(second.body.registrationGeneration).toBe(2);
  });

  it('lost-response replay returns the original receipt, one row', async () => {
    const launchId = randomUUID();
    // First response is treated as lost (crash-after-commit): the
    // daemon replays the identical request with the same launchId.
    const first = await create({ launchId }).expect(201);
    expect(first.body.launchId).toBe(launchId);
    expect(first.body.idempotentReplay).toBe(false);
    expect(first.body.sessionGeneration).toBe(3);

    const replay = await create({ launchId }).expect(201);
    expect(replay.body.registrationId).toBe(first.body.registrationId);
    expect(replay.body.sessionGeneration).toBe(3);
    expect(replay.body.registrationGeneration).toBe(3);
    expect(replay.body.status).toBe('active');
    expect(replay.body.idempotentReplay).toBe(true);
    expect(await launchRows(launchId)).toHaveLength(1);
    expect(await auditActions(first.body.registrationId)).toEqual([
      'delivery.registration_create',
      'delivery.registration_replay',
    ]);
  });

  it('changed payload under the same launchId conflicts, no new row', async () => {
    const launchId = randomUUID();
    const first = await create({ launchId }).expect(201);
    for (const changed of [
      { providerSessionRef: 'sess-opaque-2' },
      { providerThreadRef: 'thread-opaque-2' },
      { providerThreadRef: null },
      { accountHomeIdentity: 'home-opaque-2' },
      { providerKind: 'claude' },
    ]) {
      const res = await create({ launchId, ...changed });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('registration_conflict');
      expect(res.body.error.details).toMatchObject({
        launchId,
        registrationId: first.body.registrationId,
      });
    }
    expect(await launchRows(launchId)).toHaveLength(1);
    const actions = await auditActions(first.body.registrationId);
    expect(actions[0]).toBe('delivery.registration_create');
    expect(actions.slice(1)).toEqual(
      Array(5).fill('delivery.registration_conflict'),
    );
    // The original registration is still the active one.
    const rows = await launchRows(launchId);
    expect(rows[0].status).toBe('active');
  });

  it('concurrent identical requests settle to one row, one receipt', async () => {
    const launchId = randomUUID();
    const results = await Promise.all([
      create({ launchId }),
      create({ launchId }),
      create({ launchId }),
      create({ launchId }),
    ]);
    for (const res of results) expect(res.status).toBe(201);
    const ids = new Set(results.map((r) => r.body.registrationId));
    expect(ids.size).toBe(1);
    const gens = new Set(results.map((r) => r.body.sessionGeneration));
    expect(gens.size).toBe(1);
    expect(
      results.filter((r) => r.body.idempotentReplay === false),
    ).toHaveLength(1);
    expect(
      results.filter((r) => r.body.idempotentReplay === true),
    ).toHaveLength(3);
    expect(await launchRows(launchId)).toHaveLength(1);
  });

  it('concurrent same launchId with different payloads: one wins, one conflicts', async () => {
    const launchId = randomUUID();
    const results = await Promise.all([
      create({ launchId, providerSessionRef: 'sess-race-a' }),
      create({ launchId, providerSessionRef: 'sess-race-b' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = results.find((r) => r.status === 409);
    expect(loser?.body.error.code).toBe('registration_conflict');
    expect(await launchRows(launchId)).toHaveLength(1);
  });

  it('same launchId under a different node or recipient is a new registration', async () => {
    const launchId = randomUUID();
    const first = await create({ launchId }).expect(201);
    const otherRecipient = await create({
      launchId,
      recipientAgentId: other.id,
    }).expect(201);
    expect(otherRecipient.body.registrationId).not.toBe(
      first.body.registrationId,
    );
    expect(otherRecipient.body.idempotentReplay).toBe(false);
    const otherNode = await create({ launchId, nodeId: node2Id }).expect(201);
    expect(otherNode.body.registrationId).not.toBe(first.body.registrationId);
    expect(otherNode.body.idempotentReplay).toBe(false);
    expect(await launchRows(launchId)).toHaveLength(3);
  });

  it('invalid launchId is 422; uppercase UUID normalises and replays', async () => {
    const bad = await create({ launchId: 'not-a-uuid' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    const launchId = randomUUID();
    const first = await create({ launchId: launchId.toUpperCase() }).expect(
      201,
    );
    expect(first.body.launchId).toBe(launchId);
    const replay = await create({ launchId }).expect(201);
    expect(replay.body.registrationId).toBe(first.body.registrationId);
    expect(replay.body.idempotentReplay).toBe(true);
  });

  it('replay after supersede reports current status and resurrects nothing', async () => {
    const launchA = randomUUID();
    const a = await create({ launchId: launchA }).expect(201);
    const launchB = randomUUID();
    const b = await create({
      launchId: launchB,
      providerSessionRef: 'sess-opaque-b',
    }).expect(201);
    expect(b.body.sessionGeneration).toBe(a.body.sessionGeneration + 1);

    const replayA = await create({ launchId: launchA }).expect(201);
    expect(replayA.body.registrationId).toBe(a.body.registrationId);
    expect(replayA.body.sessionGeneration).toBe(a.body.sessionGeneration);
    expect(replayA.body.status).toBe('superseded');
    expect(replayA.body.idempotentReplay).toBe(true);
    // B remains the single active registration; no new row minted.
    const active = await ds.query(
      `SELECT id FROM delivery_registrations
        WHERE node_id = $1 AND recipient_agent_id = $2
          AND provider_kind = 'codex' AND status = 'active'`,
      [nodeId, peter.id],
    );
    expect(active).toEqual([{ id: b.body.registrationId }]);
    expect(await launchRows(launchA)).toHaveLength(1);
  });

  it('CHECK pairs launch_id with a sha256-hex hash (both asymmetric NULLs and bad hashes rejected)', async () => {
    // Direct SQL against the migrated constraint (PR #133 finding
    // 12): a CHECK passes on UNKNOWN, so the nonnull-launch branch
    // must state registration_request_hash IS NOT NULL explicitly —
    // NULL ~ regex is NULL, not false. Rows are cloned from a real
    // registration so every other column/FK stays valid.
    const template = await create({ launchId: randomUUID() }).expect(201);
    // Each control gets its OWN generations/scope: cloning the
    // template generations verbatim trips
    // UQ_delivery_registrations_generation on the positive
    // controls before the CHECK is ever evaluated.
    let generation = 900_000;
    const insertPair = (
      launchId: string | null,
      hash: string | null,
    ): Promise<unknown> => {
      generation += 1;
      return ds.query(
        `INSERT INTO delivery_registrations
           (id, tenant_id, node_id, recipient_agent_id, provider_kind,
            provider_session_ref_hash, provider_thread_ref_hash,
            account_home_identity_hash, session_generation,
            registration_generation, launch_id,
            registration_request_hash, status)
         SELECT $1, tenant_id, node_id, recipient_agent_id,
                provider_kind, provider_session_ref_hash,
                provider_thread_ref_hash, account_home_identity_hash,
                $5, $6, $2, $3, 'superseded'
           FROM delivery_registrations WHERE id = $4`,
        [
          randomUUID(),
          launchId,
          hash,
          template.body.registrationId,
          generation,
          generation,
        ],
      );
    };
    const checkViolation = {
      code: '23514',
      constraint: 'CHK_delivery_registrations_launch',
    };
    const validHash = 'a'.repeat(64);
    // Positive controls: both NULL (legacy) and both set (valid).
    await insertPair(null, null);
    await insertPair(randomUUID(), validHash);
    // Asymmetric NULLs, both directions.
    await expect(insertPair(randomUUID(), null)).rejects.toMatchObject(
      checkViolation,
    );
    await expect(insertPair(null, validHash)).rejects.toMatchObject(
      checkViolation,
    );
    // Bad hashes beside a launch_id: non-hex, uppercase, short.
    for (const bad of ['g'.repeat(64), 'A'.repeat(64), 'abc123']) {
      await expect(insertPair(randomUUID(), bad)).rejects.toMatchObject(
        checkViolation,
      );
    }
  });

  it('migration down/up on the scratch database', async () => {
    const migration = new RegistrationLaunchIdempotency20270101120000();
    const runner = ds.createQueryRunner();
    try {
      await migration.down(runner);
      const gone = await ds.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = 'delivery_registrations'
            AND column_name IN ('launch_id', 'registration_request_hash')`,
      );
      expect(gone).toEqual([]);
      const indexGone = await ds.query(
        `SELECT indexname FROM pg_indexes
          WHERE indexname = 'UQ_delivery_registrations_launch_scope'`,
      );
      expect(indexGone).toEqual([]);
      await migration.up(runner);
      const back = await ds.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = 'delivery_registrations'
            AND column_name IN ('launch_id', 'registration_request_hash')`,
      );
      expect(back).toHaveLength(2);
      const indexBack = await ds.query(
        `SELECT indexname FROM pg_indexes
          WHERE indexname = 'UQ_delivery_registrations_launch_scope'`,
      );
      expect(indexBack).toHaveLength(1);
    } finally {
      await runner.release();
    }
  });
});
