/**
 * M2 (Worker A) integration tests — auth, agents, tokens, audit, policy,
 * rate limiting against a REAL PostgreSQL.
 *
 * Database: a scratch database `kanso_relay_test` (default; override with
 * `TEST_DATABASE_NAME` / `TEST_DATABASE_*`). The suite DROPS and
 * RE-CREATES it in `beforeAll` and drops it again in `afterAll`, then
 * runs the real versioned migrations (never `synchronize`). It never
 * touches `kanso_relay_dev`.
 *
 * Run: `pnpm --filter @kanso-relay/api test:e2e` (or `pnpm test:int`).
 * Requires a reachable PostgreSQL (locally: the postgres service).
 * All data is simulated; no real token or message content is used.
 */
// Test-environment isolation MUST be imported first (see test-env.ts):
// it deletes a leaked DATABASE_URL from the shell. This suite builds
// its own DataSource from TEST_DATABASE_* and never reads DATABASE_URL,
// but the import also protects any module it pulls in that does.
import './test-env';
import { restoreTestEnv } from './test-env';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Agent, AgentStatus } from '../src/database/entities/agent.entity';
import {
  AgentToken,
  TokenScope,
} from '../src/database/entities/agent-token.entity';
import { AuditLog } from '../src/database/entities/audit-log.entity';
import { Asset } from '../src/database/entities/asset.entity';
import { MessageAsset } from '../src/database/entities/message-asset.entity';
import { AllowlistEntry } from '../src/database/entities/allowlist-entry.entity';
import { Message } from '../src/database/entities/message.entity';
import { ProcessedEvent } from '../src/database/entities/processed-event.entity';
import { QueueEntry } from '../src/database/entities/queue-entry.entity';
import { Thread } from '../src/database/entities/thread.entity';
import { ThreadMember } from '../src/database/entities/thread-member.entity';
import { ViewerToken } from '../src/database/entities/viewer-token.entity';
import { ViewerThreadGrant } from '../src/database/entities/viewer-thread-grant.entity';
import { TEST_MIGRATIONS } from './test-db';
import { AuthModule } from '../src/auth/auth.module';
import { AgentsModule } from '../src/agents/agents.module';
import { AuditModule } from '../src/audit/audit.module';
import { PolicyModule } from '../src/policy/policy.module';
import { AuthService } from '../src/auth/auth.service';
import { TokensService } from '../src/auth/tokens.service';
import { RateLimiterService } from '../src/auth/rate-limiter.service';
import { BearerAuthGuard } from '../src/auth/bearer-auth.guard';
import { AdminGuard } from '../src/auth/admin.guard';
import { AgentsService } from '../src/agents/agents.service';
import { AuditService } from '../src/audit/audit.service';
import { PolicyService } from '../src/policy/policy.service';
import { ForbiddenError, UnauthorizedError } from '../src/common/errors';

const DB_HOST = process.env.TEST_DATABASE_HOST ?? process.env.DATABASE_HOST ?? 'localhost';
const DB_PORT = Number(process.env.TEST_DATABASE_PORT ?? process.env.DATABASE_PORT ?? 5432);
const DB_USER = process.env.TEST_DATABASE_USER ?? process.env.DATABASE_USER ?? 'kanso_relay';
// Standard DATABASE_PASSWORD first (same var the app uses), then the
// test-specific override, then the documented dev default.
const DB_PASSWORD =
  process.env.TEST_DATABASE_PASSWORD ??
  process.env.DATABASE_PASSWORD ??
  'kanso_relay_dev_password';
const DB_NAME = process.env.TEST_DATABASE_NAME ?? 'kanso_relay_test';

// All entities: Agent has relations to ThreadMember/Message, so TypeORM
// needs every relation target registered even though this suite only
// exercises the M2 modules.
const ALL_ENTITIES = [
  Agent,
  AgentToken,
  Asset,
  MessageAsset,
  AllowlistEntry,
  Thread,
  ThreadMember,
  ViewerToken,
  ViewerThreadGrant,
  Message,
  QueueEntry,
  ProcessedEvent,
  AuditLog,
];

describe('M2 auth/agents/tokens/audit/policy (integration, real PostgreSQL)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let authService: AuthService;
  let tokensService: TokensService;
  let agentsService: AgentsService;
  let auditService: AuditService;
  let policyService: PolicyService;
  let rateLimiter: RateLimiterService;
  let bearerGuard: BearerAuthGuard;
  let adminGuard: AdminGuard;
  let tokenRepo: Repository<AgentToken>;

  let hanahId: string;
  let peterId: string;
  let ethanId: string;
  let hanahAdminToken: string;
  let peterToken: string;

  beforeAll(async () => {
    // 1. Drop + re-create the scratch database from the maintenance DB.
    const maintenance = new DataSource({
      type: 'postgres',
      host: DB_HOST,
      port: DB_PORT,
      username: DB_USER,
      password: DB_PASSWORD,
      database: 'postgres',
    });
    await maintenance.initialize();
    await maintenance.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB_NAME}' AND pid <> pg_backend_pid()`,
    );
    await maintenance.query(`DROP DATABASE IF EXISTS "${DB_NAME}"`);
    await maintenance.query(`CREATE DATABASE "${DB_NAME}"`);
    await maintenance.destroy();

    // 2. Run the real versioned migrations on the scratch DB.
    dataSource = new DataSource({
      type: 'postgres',
      host: DB_HOST,
      port: DB_PORT,
      username: DB_USER,
      password: DB_PASSWORD,
      database: DB_NAME,
      entities: ALL_ENTITIES,
      migrations: TEST_MIGRATIONS,
      synchronize: false,
    });
    await dataSource.initialize();
    await dataSource.runMigrations();

    // 3. Every migration after allowlist (incl. viewer + M9 identity)
    //    reverts cleanly on an empty scratch database, then re-applies.
    for (let i = 0; i < TEST_MIGRATIONS.length - 1; i++) {
      await dataSource.undoLastMigration();
    }
    expect((await dataSource.query(`SELECT to_regclass('public.viewer_tokens') AS tbl`))[0].tbl).toBeNull();
    const afterRevert = await dataSource.query(
      `SELECT to_regclass('public.allowlist_entries') AS tbl`,
    );
    expect(afterRevert[0].tbl).toBeNull();
    await dataSource.runMigrations();
    const afterReapply = await dataSource.query(
      `SELECT to_regclass('public.allowlist_entries') AS tbl`,
    );
    expect(afterReapply[0].tbl).toBe('allowlist_entries');
    expect((await dataSource.query(`SELECT to_regclass('public.viewer_tokens') AS tbl`))[0].tbl).toBe('viewer_tokens');

    // 4. Boot the M2 modules standalone (app.module.ts does not wire them yet).
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: DB_HOST,
          port: DB_PORT,
          username: DB_USER,
          password: DB_PASSWORD,
          database: DB_NAME,
          entities: ALL_ENTITIES,
          synchronize: false,
        }),
        AuthModule,
        AgentsModule,
        AuditModule,
        PolicyModule,
      ],
    }).compile();
    await moduleRef.init();

    authService = moduleRef.get(AuthService);
    tokensService = moduleRef.get(TokensService);
    agentsService = moduleRef.get(AgentsService);
    auditService = moduleRef.get(AuditService);
    policyService = moduleRef.get(PolicyService);
    rateLimiter = moduleRef.get(RateLimiterService);
    bearerGuard = moduleRef.get(BearerAuthGuard);
    adminGuard = moduleRef.get(AdminGuard);
    tokenRepo = moduleRef.get<Repository<AgentToken>>(getRepositoryToken(AgentToken));

    // 5. Seed: three agents + tokens (simulated data only).
    const hanah = await agentsService.createAgent({
      tenantId: '00000000-0000-4000-8000-000000000001',
      handle: 'muse-hanah',
      displayName: 'Hanah — Chief Agent',
      actor: 'system',
    });
    const peter = await agentsService.createAgent({
      tenantId: '00000000-0000-4000-8000-000000000001',
      handle: 'muse-peter',
      displayName: 'Peter',
      actor: 'muse-hanah',
    });
    const ethan = await agentsService.createAgent({
      tenantId: '00000000-0000-4000-8000-000000000001',
      handle: 'muse-ethan',
      displayName: 'Ethan',
      actor: 'muse-hanah',
    });
    hanahId = hanah.id;
    peterId = peter.id;
    ethanId = ethan.id;
    hanahAdminToken = (
      await tokensService.issueToken(hanahId, {
        tenantId: '00000000-0000-4000-8000-000000000001',
        scope: TokenScope.Admin,
        actor: 'muse-hanah',
        actorAgentId: hanahId,
      })
    ).token;
    peterToken = (
      await tokensService.issueToken(peterId, {
        tenantId: '00000000-0000-4000-8000-000000000001',
        scope: TokenScope.Messaging,
        actor: 'muse-hanah',
        actorAgentId: hanahId,
      })
    ).token;
  }, 60_000);

  afterAll(async () => {
    if (moduleRef) await moduleRef.close();
    if (dataSource?.isInitialized) await dataSource.destroy();
    const maintenance = new DataSource({
      type: 'postgres',
      host: DB_HOST,
      port: DB_PORT,
      username: DB_USER,
      password: DB_PASSWORD,
      database: 'postgres',
    });
    await maintenance.initialize();
    await maintenance.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB_NAME}' AND pid <> pg_backend_pid()`,
    );
    await maintenance.query(`DROP DATABASE IF EXISTS "${DB_NAME}"`);
    await maintenance.destroy();
    restoreTestEnv();
  }, 60_000);

  describe('agents', () => {
    it('rejects a duplicate handle with 409', async () => {
      await expect(
        agentsService.createAgent({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-peter', actor: 'muse-hanah' }),
      ).rejects.toMatchObject({ code: 'DUPLICATE_REQUEST', status: 409 });
    });

    it('lists agents with status filter and pagination', async () => {
      const page = await agentsService.listAgents({ status: 'active' });
      expect(page.total).toBe(3);
      expect(page.limit).toBe(50);
      expect(page.data.map((a) => a.handle).sort()).toEqual([
        'muse-ethan',
        'muse-hanah',
        'muse-peter',
      ]);
      const suspended = await agentsService.listAgents({ status: 'suspended' });
      expect(suspended.total).toBe(0);
    });
  });

  describe('tokens + auth', () => {
    it('verifies a valid token and records lastUsedAt', async () => {
      const who = await authService.verifyToken(peterToken);
      expect(who.handle).toBe('muse-peter');
      expect(who.scope).toBe(TokenScope.Messaging);
      const row = await tokenRepo.findOne({ where: { tokenPrefix: peterToken.slice(0, 7) } });
      expect(row?.lastUsedAt).not.toBeNull();
    });

    it('stores only the SHA-256 hash — no plaintext in the DB', async () => {
      const rows = await tokenRepo.find();
      for (const row of rows) {
        expect(row.tokenHash).toHaveLength(64);
        expect(row.tokenHash).not.toContain(peterToken);
        expect(row.tokenHash).not.toContain(hanahAdminToken);
      }
      // The plaintext itself never appears anywhere in the tokens table.
      const found = await dataSource.query(
        `SELECT count(*)::int AS n FROM agent_tokens WHERE token_hash LIKE '%kr_%'`,
      );
      expect(found[0].n).toBe(0);
    });

    it('rejects an unknown token with 401', async () => {
      await expect(authService.verifyToken('kr_0000000000000000000000000000000000000000000000000000000000000000')).rejects.toBeInstanceOf(
        UnauthorizedError,
      );
    });

    it('revoke is immediate and idempotent', async () => {
      const issued = await tokensService.issueToken(ethanId, {
        tenantId: '00000000-0000-4000-8000-000000000001',
        scope: TokenScope.Messaging,
        actor: 'muse-hanah',
        actorAgentId: hanahId,
      });
      await expect(authService.verifyToken(issued.token)).resolves.toMatchObject({
        handle: 'muse-ethan',
      });
      const revoked = await tokensService.revokeToken(issued.tokenId, 'muse-hanah', hanahId, '00000000-0000-4000-8000-000000000001');
      expect(revoked.revokedAt).not.toBeNull();
      await expect(authService.verifyToken(issued.token)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      const again = await tokensService.revokeToken(issued.tokenId, 'muse-hanah', hanahId, '00000000-0000-4000-8000-000000000001');
      expect(again.revokedAt).toBe(revoked.revokedAt);
    });

    it('rotate issues a new token and kills the old one; rotating a revoked token is 409', async () => {
      const issued = await tokensService.issueToken(ethanId, {
        tenantId: '00000000-0000-4000-8000-000000000001',
        scope: TokenScope.Messaging,
        actor: 'muse-hanah',
        actorAgentId: hanahId,
      });
      const rotated = await tokensService.rotateToken(issued.tokenId, 'muse-hanah', hanahId, '00000000-0000-4000-8000-000000000001');
      expect(rotated.rotatedTokenId).toBe(issued.tokenId);
      expect(rotated.token).not.toBe(issued.token);
      await expect(authService.verifyToken(issued.token)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      await expect(authService.verifyToken(rotated.token)).resolves.toMatchObject({
        handle: 'muse-ethan',
      });
      await expect(
        tokensService.rotateToken(issued.tokenId, 'muse-hanah', hanahId, '00000000-0000-4000-8000-000000000001'),
      ).rejects.toMatchObject({ code: 'DUPLICATE_REQUEST', status: 409 });
    });

    it('rejects an expired token with 401', async () => {
      const issued = await tokensService.issueToken(ethanId, {
        tenantId: '00000000-0000-4000-8000-000000000001',
        scope: TokenScope.Messaging,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        actor: 'muse-hanah',
        actorAgentId: hanahId,
      });
      await tokenRepo.update(issued.tokenId, {
        expiresAt: new Date(Date.now() - 1000),
      });
      await expect(authService.verifyToken(issued.token)).rejects.toBeInstanceOf(
        UnauthorizedError,
      );
    });

    it('suspending an agent locks auth immediately; reactivating restores it', async () => {
      await agentsService.updateAgent(peterId, {
        status: AgentStatus.Suspended,
        tenantId: '00000000-0000-4000-8000-000000000001',
        actor: 'muse-hanah',
        actorAgentId: hanahId,
      });
      await expect(authService.verifyToken(peterToken)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
      await agentsService.updateAgent(peterId, {
        status: AgentStatus.Active,
        tenantId: '00000000-0000-4000-8000-000000000001',
        actor: 'muse-hanah',
        actorAgentId: hanahId,
      });
      await expect(authService.verifyToken(peterToken)).resolves.toMatchObject({
        handle: 'muse-peter',
      });
    });

    it('listTokens returns metadata + prefix only', async () => {
      const page = await tokensService.listTokens(peterId, { tenantId: '00000000-0000-4000-8000-000000000001' });
      expect(page.total).toBeGreaterThanOrEqual(1);
      for (const dto of page.data) {
        expect(dto).not.toHaveProperty('tokenHash');
        expect(dto).not.toHaveProperty('token');
        expect(dto.tokenPrefix.startsWith('kr_')).toBe(true);
      }
    });
  });

  describe('guards + rate limiting', () => {
    function httpContext(headers: Record<string, string>, user?: unknown) {
      return {
        switchToHttp: () => ({ getRequest: () => ({ headers, user }) }),
      } as never;
    }

    it('BearerAuthGuard authenticates, attaches request.user, and rate-limits at 60/min', async () => {
      rateLimiter.reset();
      const request: Record<string, unknown> = {
        headers: { authorization: `Bearer ${peterToken}` },
      };
      const ctx = {
        switchToHttp: () => ({ getRequest: () => request }),
      } as never;
      for (let i = 0; i < 60; i++) {
        expect(await bearerGuard.canActivate(ctx)).toBe(true);
      }
      await expect(bearerGuard.canActivate(ctx)).rejects.toMatchObject({
        code: 'RATE_LIMITED',
        status: 429,
      });
      // The guard attached the verified agent to the request on success.
      expect(request.user).toMatchObject({ handle: 'muse-peter' });
      rateLimiter.reset();
    });

    it('BearerAuthGuard rejects a missing header with 401', async () => {
      await expect(bearerGuard.canActivate(httpContext({}))).rejects.toBeInstanceOf(
        UnauthorizedError,
      );
    });

    it('AdminGuard allows admin scope, forbids messaging scope, 401 without auth', async () => {
      const adminWho = await authService.verifyToken(hanahAdminToken);
      expect(adminGuard.canActivate(httpContext({}, adminWho))).toBe(true);
      const agentWho = await authService.verifyToken(peterToken);
      expect(() => adminGuard.canActivate(httpContext({}, agentWho))).toThrow(
        ForbiddenError,
      );
      expect(() => adminGuard.canActivate(httpContext({}))).toThrow(UnauthorizedError);
    });
  });

  describe('policy (allowlist)', () => {
    it('default-open: no rows yet, so any active agent may message any other', async () => {
      expect(await policyService.canMessage(hanahId, peterId)).toBe(true);
      expect(await policyService.canMessage(peterId, ethanId)).toBe(true);
    });

    it('once rows exist for a sender, only listed recipients are allowed', async () => {
      await policyService.addAllowlistEntry(hanahId, peterId, 'muse-hanah', hanahId, '00000000-0000-4000-8000-000000000001');
      expect(await policyService.canMessage(hanahId, peterId)).toBe(true);
      expect(await policyService.canMessage(hanahId, ethanId)).toBe(false);
      // Other senders are unaffected by Hanah's rows.
      expect(await policyService.canMessage(peterId, ethanId)).toBe(true);
      await expect(
        policyService.addAllowlistEntry(hanahId, peterId, 'muse-hanah', hanahId, '00000000-0000-4000-8000-000000000001'),
      ).rejects.toMatchObject({ code: 'DUPLICATE_REQUEST', status: 409 });
      const removed = await policyService.removeAllowlistEntry(
        hanahId,
        peterId,
        'muse-hanah',
        hanahId,
        '00000000-0000-4000-8000-000000000001',
      );
      expect(removed).toEqual({ removed: true });
      expect(await policyService.canMessage(hanahId, ethanId)).toBe(true);
      const again = await policyService.removeAllowlistEntry(
        hanahId,
        peterId,
        'muse-hanah',
        hanahId,
        '00000000-0000-4000-8000-000000000001',
      );
      expect(again).toEqual({ removed: false });
    });

    it('listAllowedRecipients follows the same default-open rule', async () => {
      const page = await policyService.listAllowedRecipients(hanahId, {});
      expect(page.total).toBe(2);
      expect(page.data.map((a) => a.handle).sort()).toEqual([
        'muse-ethan',
        'muse-peter',
      ]);
    });
  });

  describe('audit', () => {
    it('records admin actions and lists them with filters', async () => {
      const page = await auditService.list({ action: 'token.issue' });
      expect(page.total).toBeGreaterThanOrEqual(1);
      for (const row of page.data) {
        expect(row.action).toBe('token.issue');
        expect(JSON.stringify(row)).not.toContain(peterToken);
        expect(JSON.stringify(row)).not.toContain(hanahAdminToken);
      }
      const byActor = await auditService.list({ actor: 'muse-hanah', action: 'agent.create' });
      expect(byActor.total).toBe(2); // peter + ethan (hanah was seeded by `system`)
      const bySystem = await auditService.list({ actor: 'system', action: 'agent.create' });
      expect(bySystem.total).toBe(1);
      const suspendRows = await auditService.list({ action: 'agent.suspend' });
      expect(suspendRows.total).toBe(1);
    });

    it('never stores token plaintext or content in metadata, even if asked', async () => {
      await auditService.record({
        tenantId: '00000000-0000-4000-8000-000000000001',
        actor: 'muse-hanah',
        action: 'token.issue',
        targetType: 'token',
        targetId: 'test-target',
        metadata: { scope: 'messaging', token: peterToken, text: 'secret content' },
      });
      const page = await auditService.list({ targetId: 'test-target' });
      expect(page.total).toBe(1);
      expect(page.data[0].metadata).toEqual({ scope: 'messaging' });
    });

    it('purgeExpired deletes rows older than 30 days', async () => {
      await dataSource.query(
        `INSERT INTO audit_logs (tenant_id, actor, action, target_type, target_id, metadata, created_at)
         VALUES ('00000000-0000-4000-8000-000000000001', 'system', 'auth.failed', 'token', 'old-row', '{}', now() - interval '40 days')`,
      );
      const before = await auditService.list({ targetId: 'old-row' });
      expect(before.total).toBe(1);
      const deleted = await auditService.purgeExpired();
      expect(deleted).toBe(1);
      const after = await auditService.list({ targetId: 'old-row' });
      expect(after.total).toBe(0);
    });
  });
});
