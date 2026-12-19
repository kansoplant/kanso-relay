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
import { RestMcpContext } from './rest-mcp-context';
import {
  registerRestAdminCases,
  registerRestAdminLifecycleCases,
} from './rest-admin-cases';
import { registerRestMessagingCases } from './rest-messaging-cases';
import { registerMcpCases } from './mcp-cases';

const MCP_ACCEPT = 'application/json, text/event-stream';

describe('REST + MCP (e2e, real PostgreSQL)', () => {
  let seedDs: DataSource;
  let moduleRef: TestingModule;
  let app: INestApplication;
  const ctx = {} as RestMcpContext;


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

  ctx.req = req;
  ctx.mcp = mcp;
  ctx.mcpTool = mcpTool;

  beforeAll(async () => {
    seedDs = await resetTestDb();
    const hanah = await seedAgent('muse-hanah', 'Hanah — Chief Agent', TokenScope.Admin);
    ctx.hanahId = hanah.agentId;
    ctx.hanahToken = hanah.token;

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
    ctx.http = request(app.getHttpServer());
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (moduleRef) await moduleRef.close();
    if (seedDs?.isInitialized) await seedDs.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  // ---- Health & identity -------------------------------------------------


  registerRestAdminCases(ctx);
  registerRestMessagingCases(ctx);
  registerRestAdminLifecycleCases(ctx);
  registerMcpCases(ctx);
});
