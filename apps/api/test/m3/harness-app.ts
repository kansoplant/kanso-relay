import '../test-env';
import { randomUUID } from 'node:crypto';
import { json } from 'express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { Agent } from '../../src/database/entities/agent.entity';
import { AgentToken, TokenScope } from '../../src/database/entities/agent-token.entity';
import { agentTokenPrefix, generateAgentToken, hashAgentToken } from '../../src/auth/token.util';
import { RelayExceptionFilter } from '../../src/common/http-exception.filter';
import { AppModule } from '../../src/app.module';
import { dropTestDb, resetTestDb, TEST_ENTITIES, testDbOptions } from '../test-db';
import { restoreTestEnv } from '../test-env';
import { MCP_ACCEPT, nowMs } from './harness-results';

/** A booted AppModule on the scratch DB, listening on a real TCP port. */
export interface TestApp {
  app: INestApplication;
  seedDs: DataSource;
  /** Real base URL of this app (the hook and outbox talk to this). */
  relayUrl: string;
  /** supertest agent bound to the app (counts requests, see below). */
  http: ReturnType<typeof request>;
  /** Number of HTTP requests the harness has issued via `http`. */
  httpRequests: () => number;
  adminToken: string;
  adminId: string;
  /** Close the app. `dropDb: false` keeps the scratch DB (restart flows). */
  close: (opts?: { dropDb?: boolean }) => Promise<void>;
}

async function buildTestApp(seedDs: DataSource): Promise<TestApp> {
  const moduleRef: TestingModule = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.use(json({ limit: '1mb' }));
  app.useGlobalPipes(
    new ValidationPipe({ forbidNonWhitelisted: true, transform: true, whitelist: true }),
  );
  app.useGlobalFilters(new RelayExceptionFilter());
  await app.init();
  // The real hook/outbox need a real URL: listen on an ephemeral port.
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  const relayUrl = `http://127.0.0.1:${address.port}`;

  let requestCount = 0;
  const http = request(app.getHttpServer());
  // Count every request the harness issues: the quota scripts report
  // this number (harness-side HTTP), which is NOT a token count.
  const counted = new Proxy(http, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === 'function' && ['get', 'post', 'patch', 'put', 'delete'].includes(String(prop))) {
        return (...args: unknown[]) => {
          requestCount += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  }) as ReturnType<typeof request>;

  return {
    app,
    seedDs,
    relayUrl,
    http: counted,
    httpRequests: () => requestCount,
    adminToken: '',
    adminId: '',
    close: async (opts?: { dropDb?: boolean }) => {
      const dropDb = opts?.dropDb ?? true;
      await app.close();
      await moduleRef.close();
      if (seedDs.isInitialized) await seedDs.destroy();
      if (dropDb) {
        await dropTestDb();
        restoreTestEnv();
      }
    },
  };
}

/**
 * Boot the real AppModule on a freshly migrated scratch DB and seed
 * one admin agent (`muse-hanah`, scope admin) directly in the DB —
 * the same bootstrap `rest-mcp.e2e-spec` uses. Other agents are
 * created over HTTP by the specs (real path, audited).
 */
export async function bootTestApp(): Promise<TestApp> {
  const seedDs = await resetTestDb();
  const agentRepo = seedDs.getRepository(Agent);
  const tokenRepo = seedDs.getRepository(AgentToken);
  const admin = await agentRepo.save(
    agentRepo.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-hanah', displayName: 'Hanah — Chief Agent' }),
  );
  const adminToken = generateAgentToken();
  await tokenRepo.save(
    tokenRepo.create({
      tenantId: '00000000-0000-4000-8000-000000000001',
      agentId: admin.id,
      tokenHash: hashAgentToken(adminToken),
      tokenPrefix: agentTokenPrefix(adminToken),
      scope: TokenScope.Admin,
    }),
  );
  const testApp = await buildTestApp(seedDs);
  testApp.adminToken = adminToken;
  testApp.adminId = admin.id;
  return testApp;
}

/**
 * Boot the AppModule again on the EXISTING scratch DB (no reset, no
 * seed) — for relay restart flows (A10/A13). The caller reuses the
 * first boot's admin token; `adminToken`/`adminId` here are empty.
 * The DB must already be migrated (by an earlier `bootTestApp`).
 */
export async function rebootTestApp(): Promise<TestApp> {
  const seedDs = new DataSource({
    type: 'postgres',
    ...testDbOptions(),
    entities: TEST_ENTITIES,
    synchronize: false,
  });
  await seedDs.initialize();
  return buildTestApp(seedDs);
}

/** Create an agent + messaging token over the real admin REST path. */
export async function createAgent(
  testApp: TestApp,
  handle: string,
  displayName: string,
): Promise<{ agentId: string; token: string }> {
  const agent = await testApp.http
    .post('/admin/agents')
    .set('Authorization', `Bearer ${testApp.adminToken}`)
    .send({ handle, displayName })
    .expect(201);
  const issued = await testApp.http
    .post(`/admin/agents/${agent.body.id}/tokens`)
    .set('Authorization', `Bearer ${testApp.adminToken}`)
    .send({ scope: 'messaging' })
    .expect(201);
  return { agentId: agent.body.id as string, token: issued.body.token as string };
}

/** Create a DM thread over REST; returns the thread id. */
export async function createDmThread(
  testApp: TestApp,
  token: string,
  memberHandle: string,
): Promise<string> {
  const thread = await testApp.http
    .post('/threads')
    .set('Authorization', `Bearer ${token}`)
    .send({ kind: 'dm', memberHandles: [memberHandle] })
    .expect(201);
  return thread.body.id as string;
}

// ---- MCP -------------------------------------------------------------------

export interface McpToolResult {
  isError?: boolean;
  data: unknown;
  raw: unknown;
}

/** tools/call wrapper; returns the parsed JSON inside the text block. */
export async function mcpTool(
  testApp: TestApp,
  token: string,
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const res = await testApp.http
    .post('/mcp')
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', MCP_ACCEPT)
    .send({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    })
    .expect(200);
  const result = res.body.result as {
    content: { type: string; text: string }[];
    isError?: boolean;
  };
  return {
    isError: result.isError,
    data: JSON.parse(result.content[0].text),
    raw: res.body,
  };
}

/** Send one DM via MCP `send_message`; returns the sent message id. */
export async function sendViaMcp(
  testApp: TestApp,
  token: string,
  id: number,
  to: string,
  text: string,
): Promise<{ messageId: string; sentMs: number }> {
  const sentMs = nowMs();
  const sent = await mcpTool(testApp, token, id, 'send_message', {
    to,
    text,
    idempotencyKey: randomUUID(),
  });
  if (sent.isError) {
    throw new Error(`send_message failed: ${JSON.stringify(sent.data)}`);
  }
  const data = sent.data as { messageId: string; duplicate: boolean };
  if (data.duplicate) throw new Error('send_message unexpectedly returned duplicate=true');
  return { messageId: data.messageId, sentMs };
}

/**
 * Read the caller's inbox via MCP `inbox`.
 *
 * `status` defaults to `'pending'`; a worker that has just been woken
 * reads with `'claimed'`, because the hook already claimed the batch
 * (mcp.md §3.3: inbox is read-only, it does not claim).
 */
export async function inboxViaMcp(
  testApp: TestApp,
  token: string,
  id: number,
  limit = 50,
  status = 'pending',
): Promise<{ messages: { id: string; text: string }[]; total: number }> {
  const res = await mcpTool(testApp, token, id, 'inbox', { limit, status });
  if (res.isError) throw new Error(`inbox failed: ${JSON.stringify(res.data)}`);
  return res.data as { messages: { id: string; text: string }[]; total: number };
}

// ---- REST queue ------------------------------------------------------------

/** Ack one claimed batch (the wake payload's batch_id + entry_ids). */
export async function ackBatch(
  testApp: TestApp,
  token: string,
  batchId: string,
  entryIds: string[],
): Promise<{ acked: string[]; missing: string[] }> {
  const ack = await testApp.http
    .post('/queue/ack')
    .set('Authorization', `Bearer ${token}`)
    .send({ batchId, entryIds })
    .expect(200);
  return {
    acked: ack.body.acked as string[],
    missing: ack.body.missing as string[],
  };
}

/** Number of pending entries in the caller's queue (REST GET /queue). */
export async function pendingCount(testApp: TestApp, token: string): Promise<number> {
  const res = await testApp.http
    .get('/queue')
    .query({ status: 'pending', limit: 1 })
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
  return res.body.total as number;
}

// ---- Hook ------------------------------------------------------------------
