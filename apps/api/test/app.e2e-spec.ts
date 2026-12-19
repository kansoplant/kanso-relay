// Test-environment isolation MUST be imported first (see
// test-env.ts): it deletes a leaked DATABASE_URL from the shell and
// points DATABASE_* at the scratch DB, so this suite boots against
// the migrated scratch database instead of whatever the shell points
// at (previously: the dev database, or a URL without tables).
import './test-env';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from './../src/app.module';
import { Agent } from './../src/database/entities/agent.entity';
import {
  AgentToken,
  TokenScope,
} from './../src/database/entities/agent-token.entity';
import {
  agentTokenPrefix,
  generateAgentToken,
  hashAgentToken,
} from './../src/auth/token.util';
import { dropTestDb, resetTestDb } from './test-db';
import { restoreTestEnv } from './test-env';

// E2E smoke test for GET /health. It boots the real AppModule, so it
// requires a reachable PostgreSQL (TypeOrmModule connects eagerly on
// app.init(), even though /health itself never touches the DB):
// locally `docker compose up -d postgres`, in CI the postgres:16 service.
// It runs the real migrations on the scratch database (see test-db.ts),
// so /health queue counts are measured against migrated tables.
describe('AppController (e2e)', () => {
  let app: INestApplication | undefined;
  let seedDs: DataSource | undefined;

  // TypeORM retries the connection ~10 times when the DB is down, so the
  // default 5 s hook timeout is too short; 30 s covers a slow first connect.
  beforeAll(async () => {
    seedDs = await resetTestDb();
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  }, 30_000);

  afterAll(async () => {
    if (app) await app.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  });

  it('/health (GET)', async () => {
    const res = await request(app!.getHttpServer()).get('/health').expect(200);
    // Minimal public shape per rest.md §5.1 (Worker C). Queue depth is
    // NOT public (finding 4.7c) — it lives on GET /admin/health.
    // The scratch database is migrated in beforeAll, so the admin
    // shape below is measured against real tables.
    expect(res.body).toMatchObject({
      status: 'ok',
      version: '0.1.0',
      database: 'ok',
    });
    expect(res.body).not.toHaveProperty('queueDepth');
    expect(res.body).not.toHaveProperty('deadLetterCount');
    expect(typeof res.body.uptimeSeconds).toBe('number');
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('/admin/health (GET) returns queue depth for an admin token', async () => {
    // Seeded directly (same pattern as rest-mcp.e2e-spec): an admin
    // agent + token, no HTTP before the assertion.
    const ds = app!.get(DataSource);
    const agent = await ds
      .getRepository(Agent)
      .save({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-hanah', displayName: 'Hanah — Chief Agent' });
    const token = generateAgentToken();
    await ds.getRepository(AgentToken).save({
      tenantId: '00000000-0000-4000-8000-000000000001',
      agentId: agent.id,
      tokenHash: hashAgentToken(token),
      tokenPrefix: agentTokenPrefix(token),
      scope: TokenScope.Admin,
    });
    const res = await request(app!.getHttpServer())
      .get('/admin/health')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      version: '0.1.0',
      database: 'ok',
      queueDepth: 0,
      deadLetterCount: 0,
    });
  });
});
