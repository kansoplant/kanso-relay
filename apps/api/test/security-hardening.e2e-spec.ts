/**
 * Security-hardening end-to-end tests (CODE-REVIEW-REMEDIATION-2026-12-08
 * finding 4.7) — real HTTP via supertest, real AppModule, real
 * PostgreSQL on the scratch database (see test-db.ts).
 *
 * Covers:
 * - 4.7(b) security headers on GET /health and on a 401 response,
 *   and no `x-powered-by`.
 * - 4.7(c) public GET /health is minimal (no queue fields); queue
 *   depth moved to admin-authenticated GET /admin/health.
 * - 4.7(d) pre-auth per-IP rate limit: a burst of invalid tokens
 *   ends in 429 RATE_LIMITED without reaching the auth guard.
 *
 * The pre-auth burst test MUST stay last: it spends the whole
 * per-IP budget for the window, so later requests from the same
 * test client would 429. Run with `--runInBand` and
 * `TEST_DATABASE_NAME=kanso_relay_test_cr_sec` (or any scratch DB).
 * All data is simulated.
 */
// Test-environment isolation MUST be imported first (see test-env.ts).
import './test-env';
import { randomBytes } from 'node:crypto';
import { json } from 'express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
// Literal, not the shared constant: this suite must also compile (and
// fail behaviourally) before the fix lands. Must stay equal to
// PRE_AUTH_LIMIT in @kanso-relay/shared.
const PRE_AUTH_LIMIT = 300;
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

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
};

describe('Security hardening 4.7 (e2e, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let app: INestApplication;
  let http: ReturnType<typeof request>;

  let adminToken: string;
  let agentToken: string;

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

  function expectSecurityHeaders(res: request.Response): void {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(res.headers[name]).toBe(value);
    }
    expect(res.headers['x-powered-by']).toBeUndefined();
  }

  beforeAll(async () => {
    seedDs = await resetTestDb();
    adminToken = (
      await seedAgent('muse-hanah', 'Hanah — Chief Agent', TokenScope.Admin)
    ).token;
    agentToken = (
      await seedAgent('muse-peter', 'Peter', TokenScope.Messaging)
    ).token;

    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    // Mirror main.ts: 1 MB JSON limit so 256 KiB texts parse.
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
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (moduleRef) await moduleRef.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  });

  it('GET /health returns the minimal public shape (no queue fields)', async () => {
    const res = await http.get('/health').expect(200);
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

  it('GET /health carries the security headers and no x-powered-by', async () => {
    const res = await http.get('/health').expect(200);
    expectSecurityHeaders(res);
  });

  it('a 401 response carries the security headers and no x-powered-by', async () => {
    const res = await http.get('/me').expect(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
    expectSecurityHeaders(res);
  });

  it('GET /admin/health requires auth (401 without a token)', async () => {
    await http.get('/admin/health').expect(401);
  });

  it('GET /admin/health rejects a messaging-scope token (403)', async () => {
    const res = await http
      .get('/admin/health')
      .set('Authorization', `Bearer ${agentToken}`)
      .expect(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('GET /admin/health returns queue depth for an admin token', async () => {
    const res = await http
      .get('/admin/health')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      database: 'ok',
      queueDepth: 0,
      deadLetterCount: 0,
    });
    expect(typeof res.body.uptimeSeconds).toBe('number');
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('pre-auth burst with invalid tokens ends in 429 RATE_LIMITED', async () => {
    // Must stay last in this file: it spends the per-IP budget.
    // Well-formed but unknown tokens: each one would cost a DB
    // lookup if no pre-auth limit existed.
    const invalid = `kr_${randomBytes(32).toString('hex')}`;
    let unauthorized = 0;
    let limited = 0;
    const total = PRE_AUTH_LIMIT + 20;
    for (let i = 0; i < total; i++) {
      const res = await http
        .get('/me')
        .set('Authorization', `Bearer ${invalid}`);
      if (res.status === 401) unauthorized++;
      else if (res.status === 429) {
        limited++;
        expect(res.body.error.code).toBe('RATE_LIMITED');
      } else {
        throw new Error(
          `unexpected status ${res.status}: ${JSON.stringify(res.body)}`,
        );
      }
    }
    // The first ~300 probes reach the DB (401); the tail is stopped
    // before auth at the IP limit.
    expect(unauthorized).toBeGreaterThanOrEqual(1);
    expect(unauthorized).toBeLessThanOrEqual(
      PRE_AUTH_LIMIT,
    );
    expect(limited).toBeGreaterThanOrEqual(10);
  });
});
