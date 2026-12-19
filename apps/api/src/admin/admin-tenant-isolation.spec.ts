/**
 * Cross-tenant negative tests for admin/owner UUID surfaces (M9):
 * a UUID from another tenant must look exactly like a missing row
 * (404, no existence leak) on every admin surface.
 */
import { AgentsService } from '../agents/agents.service';
import { TokensService } from '../auth/tokens.service';
import { ViewerTokensService } from '../auth/viewer-tokens.service';
import { PolicyService } from '../policy/policy.service';
import { ViewerService } from '../viewer/viewer.service';
import { AdminService } from './admin.service';
import { NotFoundError } from '../common/errors';

const TENANT_B = '00000000-0000-4000-8000-000000000002';
const audit = { record: jest.fn(async (v: unknown) => v) };
const nullRepo = () => ({
  findOne: jest.fn(async () => null),
  find: jest.fn(async () => []),
  findAndCount: jest.fn(async () => [[], 0]),
  create: jest.fn((v: unknown) => v),
  save: jest.fn(async (v: unknown) => v),
  remove: jest.fn(async () => undefined),
});

describe('admin cross-tenant isolation', () => {
  beforeEach(() => jest.clearAllMocks());

  it('agents get/update 404 for other-tenant UUID', async () => {
    const repo = nullRepo();
    const svc = new AgentsService(repo as never, audit as never);
    await expect(svc.getAgent('a1', TENANT_B)).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.updateAgent('a1', { tenantId: TENANT_B, actor: 'admin' }))
      .rejects.toBeInstanceOf(NotFoundError);
    expect(repo.findOne).toHaveBeenCalledWith({ where: { id: 'a1', tenantId: TENANT_B } });
  });

  it('agent tokens issue/list/rotate/revoke 404 cross-tenant', async () => {
    const tokens = nullRepo(); const agents = nullRepo();
    const svc = new TokensService(tokens as never, agents as never, audit as never);
    await expect(svc.issueToken('a1', { tenantId: TENANT_B, actor: 'admin' }))
      .rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.listTokens('a1', { tenantId: TENANT_B }))
      .rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.rotateToken('t1', 'admin', null, TENANT_B))
      .rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.revokeToken('t1', 'admin', null, TENANT_B))
      .rejects.toBeInstanceOf(NotFoundError);
    expect(tokens.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 't1', tenantId: TENANT_B } }));
  });

  it('allowlist add/list/remove are tenant-scoped', async () => {
    const allow = nullRepo(); const agents = nullRepo();
    const svc = new PolicyService(allow as never, agents as never, audit as never);
    await expect(svc.addAllowlistEntry('a1', 'a2', 'admin', null, TENANT_B))
      .rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.removeAllowlistEntry('a1', 'a2', 'admin', null, TENANT_B))
      .resolves.toEqual({ removed: false });
    await svc.listAllowlist(undefined, { tenantId: TENANT_B });
    expect(allow.findAndCount).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId: TENANT_B } }));
  });

  it('viewer tokens issue/list/revoke 404 cross-tenant', async () => {
    const tokens = nullRepo(); const agents = nullRepo();
    const svc = new ViewerTokensService(tokens as never, agents as never, audit as never);
    const actor = { handle: 'owner', agentId: 'o1', tenantId: TENANT_B };
    await expect(svc.issue('a1', undefined, actor)).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.list('a1', TENANT_B)).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.revoke('t1', actor)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('viewer grants grant/list/revoke 404 cross-tenant', async () => {
    const grants = nullRepo(); const tokens = nullRepo();
    const messaging = { getThreadAsAdmin: jest.fn(async () => { throw new NotFoundError('Thread not found'); }) };
    const svc = new ViewerService(grants as never, tokens as never, nullRepo() as never,
      messaging as never, {} as never, {} as never, audit as never);
    const actor = { handle: 'owner', agentId: 'o1', tenantId: TENANT_B };
    await expect(svc.listGrants('t1', TENANT_B)).rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.grantThread('t1',
      { threadId: 'th1', reason: 'cross tenant check' }, actor))
      .rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.revokeGrant('t1', 'th1', { reason: 'cross tenant check' }, actor))
      .rejects.toBeInstanceOf(NotFoundError);
  });

  it('break-glass purge/inspect 404 cross-tenant message', async () => {
    const messages = nullRepo();
    const dataSource = {
      transaction: async (cb: (m: unknown) => Promise<unknown>) =>
        cb({ getRepository: () => messages }),
    };
    const svc = new AdminService(dataSource as never, audit as never,
      {} as never, {} as never);
    const actor = { handle: 'admin', agentId: 'o1', tenantId: TENANT_B } as never;
    await expect(svc.purgeMessage('m1', 'reason', actor))
      .rejects.toBeInstanceOf(NotFoundError);
    await expect(svc.inspectMessage('m1', 'reason', actor))
      .rejects.toBeInstanceOf(NotFoundError);
    expect(messages.findOne).toHaveBeenCalledWith(
      { where: { id: 'm1', tenantId: TENANT_B } });
  });
});
