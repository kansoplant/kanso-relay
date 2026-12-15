/**
 * REST + MCP end-to-end tests (Worker C, M2) — real HTTP via supertest,
 * real AppModule, real PostgreSQL on the scratch database
 * `kanso_relay_test` (see `test-db.ts`; NEVER `kanso_relay_dev`).
 *
 * Run: `pnpm --filter @kanso-relay/api test:e2e --runInBand`
 * (suites sharing one scratch DB must not run in parallel).
 * Requires a reachable PostgreSQL (locally: the postgres service).
 * All data is simulated; the master key is generated fresh per run.
 *
 * Flow: admin seeds -> agents/tokens -> DM send/duplicate -> queue
 * claim/ack (incl. second ack -> missing) -> group send (one entry per
 * recipient) -> revoke/rotate -> break-glass purge/inspect with audit
 * -> rate limit -> MCP initialize/tools/send/inbox/ack over JSON-RPC.
 */
// Test-environment isolation MUST be imported first: it deletes a
// leaked DATABASE_URL from the shell and points DATABASE_* at the
// scratch DB (see test-env.ts). No other import may precede it.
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

const MCP_ACCEPT = 'application/json, text/event-stream';

describe('REST + MCP (e2e, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let app: INestApplication;
  let http: ReturnType<typeof request>;

  let hanahToken: string;
  let peterToken: string;
  let ethanToken: string;
  let outsiderToken: string;
  let hanahId: string;
  let peterId: string;
  let ethanId: string;
  let dmThreadId: string;
  let dmMessageId: string;
  let groupThreadId: string;
  let groupMessageId: string;

  /** Insert an agent + one token directly (bootstrap, before any HTTP). */
  async function seedAgent(
    handle: string,
    displayName: string,
    scope: TokenScope,
  ): Promise<{ agentId: string; token: string }> {
    const agentRepo = seedDs.getRepository(Agent);
    const tokenRepo = seedDs.getRepository(AgentToken);
    const agent = await agentRepo.save(
      agentRepo.create({ handle, displayName }),
    );
    const token = generateAgentToken();
    await tokenRepo.save(
      tokenRepo.create({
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

  function mcp(token: string, body: Record<string, unknown>): request.Test {
    return req()
      .post('/mcp')
      .set('Authorization', `Bearer ${token}`)
      .set('Accept', MCP_ACCEPT)
      .send(body);
  }

  /** tools/call wrapper; returns the parsed JSON inside the text block. */
  async function mcpTool(
    token: string,
    id: number,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError?: boolean; data: unknown; raw: unknown }> {
    const res = await mcp(token, {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }).expect(200);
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

  beforeAll(async () => {
    seedDs = await resetTestDb();
    const hanah = await seedAgent('muse-hanah', 'Hanah — Chief Agent', TokenScope.Admin);
    hanahId = hanah.agentId;
    hanahToken = hanah.token;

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
  }, 60_000);

  // ---- Health & identity -------------------------------------------------

  it('GET /health returns the minimal public shape without auth (no queue fields)', async () => {
    const res = await http.get('/health').expect(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      version: '0.1.0',
      database: 'ok',
    });
    // Queue depth is not public (finding 4.7c) — it lives on
    // GET /admin/health; see security-hardening.e2e-spec.ts.
    expect(res.body).not.toHaveProperty('queueDepth');
    expect(res.body).not.toHaveProperty('deadLetterCount');
    expect(typeof res.body.uptimeSeconds).toBe('number');
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('GET /me: 401 without token, 401 for unknown token, 200 for admin', async () => {
    await http
      .get('/me')
      .expect(401)
      .expect((res) => {
        expect(res.body.error.code).toBe('UNAUTHORIZED');
      });
    await http
      .get('/me')
      .set('Authorization', 'Bearer kr_0000000000000000000000000000000000000000000000000000000000000000')
      .expect(401);
    const res = await http
      .get('/me')
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(res.body).toEqual({
      agentId: hanahId,
      handle: 'muse-hanah',
      displayName: 'Hanah — Chief Agent',
      scope: 'admin',
      status: 'active',
    });
  });

  // ---- Admin: agents & tokens --------------------------------------------

  it('admin creates agents; duplicate handle 409, bad handle 422', async () => {
    const peter = await http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ handle: 'muse-peter', displayName: 'Peter' })
      .expect(201);
    peterId = peter.body.id;
    expect(peter.body).toMatchObject({ handle: 'muse-peter', status: 'active' });

    await http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ handle: 'muse-peter' })
      .expect(409)
      .expect((res) => expect(res.body.error.code).toBe('DUPLICATE_REQUEST'));

    await http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ handle: 'BAD HANDLE' })
      .expect(422)
      .expect((res) => expect(res.body.error.code).toBe('VALIDATION_ERROR'));

    const ethan = await http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ handle: 'muse-ethan', displayName: 'Ethan' })
      .expect(201);
    ethanId = ethan.body.id;

    await http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ handle: 'muse-outsider', displayName: 'Outsider' })
      .expect(201);

    const list = await http
      .get('/admin/agents')
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(list.body.total).toBe(4);
    expect(list.body.data.map((a: { handle: string }) => a.handle).sort()).toEqual([
      'muse-ethan',
      'muse-hanah',
      'muse-outsider',
      'muse-peter',
    ]);
  });

  it('admin issues tokens (plaintext once); list shows prefix only', async () => {
    const issued = await http
      .post(`/admin/agents/${peterId}/tokens`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ scope: 'messaging' })
      .expect(201);
    peterToken = issued.body.token;
    expect(peterToken.startsWith('kr_')).toBe(true);
    expect(issued.body).toMatchObject({ agentId: peterId, scope: 'messaging' });

    const ethanIssued = await http
      .post(`/admin/agents/${ethanId}/tokens`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({})
      .expect(201);
    ethanToken = ethanIssued.body.token;

    // Token for the non-member outsider (used for the 404 checks below).
    const agentsList = await http
      .get('/admin/agents')
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    const outsiderId = agentsList.body.data.find(
      (a: { handle: string }) => a.handle === 'muse-outsider',
    ).id;
    const outsiderTokenRes = await http
      .post(`/admin/agents/${outsiderId}/tokens`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({})
      .expect(201);
    outsiderToken = outsiderTokenRes.body.token;

    const list = await http
      .get(`/admin/agents/${peterId}/tokens`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(list.body.total).toBe(1);
    // `tokenPrefix` is `kr_` + 4 hex chars of the plaintext token.
    expect(list.body.data[0].tokenPrefix).toMatch(/^kr_[0-9a-f]{4}$/);
    expect(list.body.data[0]).not.toHaveProperty('token');
    expect(list.body.data[0]).not.toHaveProperty('tokenHash');

    await http
      .post(`/admin/agents/${randomUUID()}/tokens`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({})
      .expect(404);

    await http
      .post(`/admin/agents/${peterId}/tokens`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ expiresAt: '2020-01-01T00:00:00.000Z' })
      .expect(422);
  });

  it('messaging token on an admin endpoint is 403', async () => {
    await http
      .get('/admin/agents')
      .set('Authorization', `Bearer ${peterToken}`)
      .expect(403)
      .expect((res) => expect(res.body.error.code).toBe('FORBIDDEN'));
  });

  // ---- DM: send, duplicate, metadata reads -------------------------------

  it('DM send 201, duplicate key 200 with duplicate=true, metadata only', async () => {
    const thread = await http
      .post('/threads')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ kind: 'dm', memberHandles: ['muse-hanah'] })
      .expect(201);
    dmThreadId = thread.body.id;
    expect(thread.body.kind).toBe('dm');
    expect(thread.body.members).toHaveLength(2);

    const key = randomUUID();
    const sent = await http
      .post(`/threads/${dmThreadId}/messages`)
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ text: 'Hello Hanah, draft is ready.', idempotencyKey: key })
      .expect(201);
    dmMessageId = sent.body.messageId;
    expect(sent.body).toMatchObject({
      threadId: dmThreadId,
      status: 'queued',
      duplicate: false,
    });

    const dup = await http
      .post(`/threads/${dmThreadId}/messages`)
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ text: 'Hello Hanah, draft is ready.', idempotencyKey: key })
      .expect(200);
    expect(dup.body).toMatchObject({ messageId: dmMessageId, duplicate: true });

    // Metadata only: no content field anywhere.
    const list = await http
      .get(`/threads/${dmThreadId}/messages`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(list.body.total).toBe(1);
    expect(list.body.data[0]).toMatchObject({ id: dmMessageId, status: 'queued' });
    expect(list.body.data[0]).not.toHaveProperty('text');

    const one = await http
      .get(`/messages/${dmMessageId}`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(one.body).not.toHaveProperty('text');
  });

  it('send validation: empty text, missing key, oversize text all 422', async () => {
    await http
      .post(`/threads/${dmThreadId}/messages`)
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ text: '   ', idempotencyKey: randomUUID() })
      .expect(422);
    await http
      .post(`/threads/${dmThreadId}/messages`)
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ text: 'hello' })
      .expect(422);
    await http
      .post(`/threads/${dmThreadId}/messages`)
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ text: 'x'.repeat(257 * 1024), idempotencyKey: randomUUID() })
      .expect(422);
  });

  // ---- Queue: claim / ack / ack-again ------------------------------------

  it('queue: hanah reads, claims (decrypted), acks; second ack is missing', async () => {
    const list = await http
      .get('/queue')
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(list.body.total).toBe(1);
    expect(list.body.data[0]).toMatchObject({
      messageId: dmMessageId,
      status: 'pending',
    });
    expect(list.body.data[0]).not.toHaveProperty('text');

    const claim = await http
      .post('/queue/claim')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ limit: 10 })
      .expect(200);
    expect(claim.body.count).toBe(1);
    expect(claim.body.leaseSeconds).toBe(300);
    expect(claim.body.messages).toHaveLength(1);
    expect(claim.body.messages[0]).toMatchObject({
      id: dmMessageId,
      text: 'Hello Hanah, draft is ready.',
    });
    const entryId = claim.body.entries[0].id;
    const batchId = claim.body.batchId;

    const ack = await http
      .post('/queue/ack')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ batchId, entryIds: [entryId] })
      .expect(200);
    expect(ack.body).toEqual({ batchId, acked: [entryId], missing: [] });

    const ackAgain = await http
      .post('/queue/ack')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ batchId, entryIds: [entryId] })
      .expect(200);
    expect(ackAgain.body).toEqual({ batchId, acked: [], missing: [entryId] });

    const empty = await http
      .get('/queue')
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(empty.body.total).toBe(0);

    // Reading another agent's mailbox by handle is 403.
    await http
      .get('/queue')
      .query({ recipientHandle: 'muse-hanah' })
      .set('Authorization', `Bearer ${peterToken}`)
      .expect(403);
  });

  // ---- Group: one entry per recipient, non-member 404 --------------------

  it('group send gives each member exactly one entry; non-member gets 404', async () => {
    const thread = await http
      .post('/threads')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ kind: 'group', memberHandles: ['muse-peter', 'muse-ethan'] })
      .expect(201);
    groupThreadId = thread.body.id;
    expect(thread.body.members).toHaveLength(3);

    // DM member add/remove are 422.
    await http
      .post(`/threads/${dmThreadId}/members`)
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ agentHandle: 'muse-ethan' })
      .expect(422);
    await http
      .delete(`/threads/${dmThreadId}/members/${ethanId}`)
      .set('Authorization', `Bearer ${peterToken}`)
      .expect(422);

    // Add + remove a member on the group (audit-covered, then send).
    const outsider = await http
      .get('/admin/agents')
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    const outsiderId = outsider.body.data.find(
      (a: { handle: string }) => a.handle === 'muse-outsider',
    ).id;
    await http
      .post(`/threads/${groupThreadId}/members`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ agentHandle: 'muse-outsider' })
      .expect(201);
    await http
      .delete(`/threads/${groupThreadId}/members/${outsiderId}`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200)
      .expect((res) => expect(res.body.removed).toBe(true));

    const sent = await http
      .post(`/threads/${groupThreadId}/messages`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ text: 'Group update for the team.', idempotencyKey: randomUUID() })
      .expect(201);
    groupMessageId = sent.body.messageId;

    for (const token of [peterToken, ethanToken]) {
      const q = await http
        .get('/queue')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(q.body.total).toBe(1);
      expect(q.body.data[0].messageId).toBe(groupMessageId);
    }

    // Non-member (outsider) cannot see the thread or its messages.
    await http
      .get(`/threads/${groupThreadId}`)
      .set('Authorization', `Bearer ${outsiderToken}`)
      .expect(404);
    await http
      .get(`/threads/${groupThreadId}/messages`)
      .set('Authorization', `Bearer ${outsiderToken}`)
      .expect(404);

    // Each recipient claims and acks their own entry.
    for (const token of [peterToken, ethanToken]) {
      const claim = await http
        .post('/queue/claim')
        .set('Authorization', `Bearer ${token}`)
        .send({})
        .expect(200);
      expect(claim.body.count).toBe(1);
      expect(claim.body.messages[0].text).toBe('Group update for the team.');
      await http
        .post('/queue/ack')
        .set('Authorization', `Bearer ${token}`)
        .send({ batchId: claim.body.batchId, entryIds: [claim.body.entries[0].id] })
        .expect(200);
    }
    const msg = await http
      .get(`/messages/${groupMessageId}`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(msg.body.status).toBe('acked');
  });

  // ---- Tokens: revoke / rotate -------------------------------------------

  it('revoked token is 403 (idempotent revoke); rotated old token is 403', async () => {
    const second = await http
      .post(`/admin/agents/${peterId}/tokens`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({})
      .expect(201);
    const secondToken = second.body.token;
    const secondId = second.body.tokenId;

    await http
      .post(`/admin/tokens/${secondId}/revoke`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({})
      .expect(200);
    await http
      .post(`/admin/tokens/${secondId}/revoke`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({})
      .expect(200);
    await http
      .get('/me')
      .set('Authorization', `Bearer ${secondToken}`)
      .expect(403)
      .expect((res) => expect(res.body.error.code).toBe('FORBIDDEN'));

    const firstList = await http
      .get(`/admin/agents/${peterId}/tokens`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    const firstTokenId = firstList.body.data.find(
      (t: { revokedAt: string | null }) => t.revokedAt === null,
    ).id;
    const rotated = await http
      .post(`/admin/tokens/${firstTokenId}/rotate`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({})
      .expect(201);
    expect(rotated.body.rotatedTokenId).toBe(firstTokenId);
    // Old token no longer works; switch to the rotated one.
    await http
      .get('/me')
      .set('Authorization', `Bearer ${peterToken}`)
      .expect(403);
    peterToken = rotated.body.token;
  });

  // ---- Break-glass purge / inspect ---------------------------------------

  it('break-glass inspect returns redacted metadata; purge deletes; both audited', async () => {
    const sent = await http
      .post(`/threads/${dmThreadId}/messages`)
      .set('Authorization', `Bearer ${peterToken}`)
      .send({ text: 'Sensitive draft, please delete.', idempotencyKey: randomUUID() })
      .expect(201);
    const targetId = sent.body.messageId;

    await http
      .post(`/admin/messages/${targetId}/inspect`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({})
      .expect(422);
    const inspected = await http
      .post(`/admin/messages/${targetId}/inspect`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ reason: 'Stuck message, need content to debug' })
      .expect(200);
    expect(inspected.body).toMatchObject({ contentRedacted: true });
    expect(inspected.body).not.toHaveProperty('text');
    expect(inspected.body).not.toHaveProperty('parts');
    expect(inspected.body).not.toHaveProperty('extensions');
    expect(JSON.stringify(inspected.body)).not.toContain('Sensitive draft');

    await http
      .post(`/admin/messages/${targetId}/purge`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({})
      .expect(422);
    const purged = await http
      .post(`/admin/messages/${targetId}/purge`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ reason: 'Owner requested deletion of sensitive message' })
      .expect(200);
    expect(purged.body).toEqual({ purged: true, messageId: targetId });

    await http
      .get(`/messages/${targetId}`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(404);
    await http
      .post(`/admin/messages/${targetId}/purge`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ reason: 'again' })
      .expect(404);

    const inspectLogs = await http
      .get('/admin/audit-logs')
      .query({ action: 'message.inspect', targetId })
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(inspectLogs.body.total).toBe(1);
    expect(inspectLogs.body.data[0]).toMatchObject({
      action: 'message.inspect',
      targetId,
    });
    expect(JSON.stringify(inspectLogs.body)).not.toContain(
      'Sensitive draft',
    );

    const purgeLogs = await http
      .get('/admin/audit-logs')
      .query({ action: 'message.purge', targetId })
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(purgeLogs.body.total).toBe(1);

    const queues = await http
      .get('/admin/queues')
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(typeof queues.body.totalPending).toBe('number');
    expect(Array.isArray(queues.body.byAgent)).toBe(true);

    const dead = await http
      .get('/admin/queues/dead-letter')
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(dead.body.total).toBe(0);
  });

  // ---- Admin retention trigger (CODE-REVIEW-REMEDIATION-2026-12-08, 4.5) --

  it('POST /admin/retention/run: 200 with counts for admin, 403 for messaging token, audited', async () => {
    const res = await http
      .post('/admin/retention/run')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({})
      .expect(200);
    expect(res.body).toMatchObject({
      markedExpired: expect.any(Number),
      purgedExpired: expect.any(Number),
      purgedAcked: expect.any(Number),
      purgedDeadLetter: expect.any(Number),
      purgedAudit: expect.any(Number),
    });

    await http
      .post('/admin/retention/run')
      .set('Authorization', `Bearer ${peterToken}`)
      .send({})
      .expect(403)
      .expect((r) => expect(r.body.error.code).toBe('FORBIDDEN'));

    const logs = await http
      .get('/admin/audit-logs')
      .query({ action: 'retention.run' })
      .set('Authorization', `Bearer ${hanahToken}`)
      .expect(200);
    expect(logs.body.total).toBeGreaterThanOrEqual(1);
    expect(logs.body.data[0]).toMatchObject({
      action: 'retention.run',
      actor: 'muse-hanah',
    });
  });

  // ---- MCP over JSON-RPC ---------------------------------------------------

  it('MCP: no token is 401; initialize negotiates; tools/list has 7 tools', async () => {
    const noAuth = await mcp('', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    }).expect(401);
    expect(noAuth.body.error.code).toBe(-32000);
    expect(noAuth.body.error.data.code).toBe('UNAUTHORIZED');

    const init = await mcp(peterToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    }).expect(200);
    expect(init.body.result.protocolVersion).toBe('2025-06-18');
    expect(init.body.result.capabilities.tools).toBeDefined();
    expect(init.body.result.serverInfo.name).toBe('kanso-relay');

    // Unknown protocol version falls back to the latest supported.
    const initFuture = await mcp(peterToken, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: {
        protocolVersion: '2099-01-01',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    }).expect(200);
    expect(initFuture.body.result.protocolVersion).toBe('2025-11-25');

    // Notification (initialized) is accepted with 202 and no body.
    await mcp(peterToken, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }).expect(202);

    const list = await mcp(peterToken, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    }).expect(200);
    expect(
      list.body.result.tools.map((t: { name: string }) => t.name).sort(),
    ).toEqual([
      'ack',
      'get_thread',
      'inbox',
      'list_peers',
      'list_threads',
      'send_message',
      'whoami',
    ]);
  });

  it('MCP: whoami, send_message, inbox, ack round-trip over JSON-RPC', async () => {
    const whoami = await mcpTool(peterToken, 10, 'whoami', {});
    expect(whoami.isError).toBeUndefined();
    expect(whoami.data).toMatchObject({ handle: 'muse-peter', scope: 'messaging' });

    const key = randomUUID();
    const sent = await mcpTool(peterToken, 11, 'send_message', {
      to: 'muse-ethan',
      text: 'Hello Ethan via MCP.',
      idempotencyKey: key,
    });
    expect(sent.isError).toBeUndefined();
    const sentData = sent.data as { messageId: string; duplicate: boolean };
    expect(sentData.duplicate).toBe(false);

    const dup = await mcpTool(peterToken, 12, 'send_message', {
      to: 'muse-ethan',
      text: 'Hello Ethan via MCP.',
      idempotencyKey: key,
    });
    expect((dup.data as { duplicate: boolean }).duplicate).toBe(true);

    const inbox = await mcpTool(ethanToken, 13, 'inbox', { limit: 10 });
    expect(inbox.isError).toBeUndefined();
    const inboxData = inbox.data as {
      messages: { id: string; text: string }[];
      total: number;
    };
    expect(inboxData.total).toBe(1);
    expect(inboxData.messages[0].id).toBe(sentData.messageId);
    expect(inboxData.messages[0].text).toBe('Hello Ethan via MCP.');

    // MCP `inbox` is read-only — it does not claim (mcp.md §3.3).
    // The entry must be claimed over REST before MCP `ack` (§3.4).
    const claim = await http
      .post('/queue/claim')
      .set('Authorization', `Bearer ${ethanToken}`)
      .send({})
      .expect(200);
    expect(claim.body.count).toBe(1);
    expect(claim.body.entries[0].messageId).toBe(sentData.messageId);

    const ack = await mcpTool(ethanToken, 14, 'ack', {
      messageIds: [sentData.messageId],
    });
    expect(ack.data).toMatchObject({
      batchId: '',
      acked: [sentData.messageId],
      missing: [],
    });

    const ackAgain = await mcpTool(ethanToken, 15, 'ack', {
      messageIds: [sentData.messageId],
    });
    expect(ackAgain.data).toMatchObject({
      acked: [],
      missing: [sentData.messageId],
    });

    const peers = await mcpTool(peterToken, 16, 'list_peers', {});
    expect(peers.isError).toBeUndefined();
    const peerHandles = (
      peers.data as { data: { handle: string }[] }
    ).data.map((p) => p.handle);
    expect(peerHandles).toContain('muse-ethan');
    expect(peerHandles).not.toContain('muse-peter');

    const threads = await mcpTool(peterToken, 17, 'list_threads', {});
    expect(
      (threads.data as { data: { id: string }[] }).data.map((t) => t.id),
    ).toContain(dmThreadId);

    const thread = await mcpTool(peterToken, 18, 'get_thread', {
      threadId: dmThreadId,
    });
    expect(thread.data).toMatchObject({ id: dmThreadId, kind: 'dm' });
  });

  it('MCP: business errors are isError with Relay codes; unknown tool is -32601', async () => {
    const unknownHandle = await mcpTool(peterToken, 20, 'send_message', {
      to: 'muse-ghost',
      text: 'hi',
      idempotencyKey: randomUUID(),
    });
    expect(unknownHandle.isError).toBe(true);
    expect(unknownHandle.data).toMatchObject({ code: 'NOT_FOUND' });

    const missingKey = await mcpTool(peterToken, 21, 'send_message', {
      to: 'muse-ethan',
      text: 'hi',
    });
    expect(missingKey.isError).toBe(true);
    expect(missingKey.data).toMatchObject({ code: 'VALIDATION_ERROR' });

    const notFound = await mcpTool(peterToken, 22, 'get_thread', {
      threadId: randomUUID(),
    });
    expect(notFound.isError).toBe(true);
    expect(notFound.data).toMatchObject({ code: 'NOT_FOUND' });

    const unknown = await mcp(peterToken, {
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: { name: 'delete_everything', arguments: {} },
    }).expect(200);
    expect(unknown.body.error.code).toBe(-32601);

    const badMethod = await mcp(peterToken, {
      jsonrpc: '2.0',
      id: 24,
      method: 'resources/list',
    }).expect(200);
    expect(badMethod.body.error.code).toBe(-32601);

    // Admin tokens cannot use messaging tools, but whoami works.
    const adminSend = await mcpTool(hanahToken, 25, 'send_message', {
      to: 'muse-peter',
      text: 'hi',
      idempotencyKey: randomUUID(),
    });
    expect(adminSend.isError).toBe(true);
    expect(adminSend.data).toMatchObject({ code: 'FORBIDDEN' });
    const adminWhoami = await mcpTool(hanahToken, 26, 'whoami', {});
    expect(adminWhoami.isError).toBeUndefined();

    // Malformed JSON body is a JSON-RPC parse error (HTTP 400, -32700).
    const malformed = await req()
      .post('/mcp')
      .set('Authorization', `Bearer ${peterToken}`)
      .set('Accept', MCP_ACCEPT)
      .set('Content-Type', 'application/json')
      .send('{"jsonrpc": "2.0", "id": 1, ')
      .expect(400);
    expect(malformed.body.error.code).toBe(-32700);
  });

  // ---- Rate limit (fresh agent, last: it burns its own bucket) -----------

  it('rate limit: 60 req/min/agent, 61st is 429 RATE_LIMITED', async () => {
    const agent = await http
      .post('/admin/agents')
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({ handle: 'muse-ratelimit', displayName: 'Rate Limit Probe' })
      .expect(201);
    const issued = await http
      .post(`/admin/agents/${agent.body.id}/tokens`)
      .set('Authorization', `Bearer ${hanahToken}`)
      .send({})
      .expect(201);
    const token = issued.body.token as string;
    for (let i = 0; i < 60; i++) {
      await http
        .get('/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
    }
    await http
      .get('/me')
      .set('Authorization', `Bearer ${token}`)
      .expect(429)
      .expect((res) => expect(res.body.error.code).toBe('RATE_LIMITED'));
  });
});
