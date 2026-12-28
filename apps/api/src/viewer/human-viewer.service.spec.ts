/**
 * Slice 4 human Messages/Monitor authority: Owner agent–agent
 * default with audit, per-thread grants, tenant binding,
 * monitor-role Messages denial, asset access. Simulated rows.
 */
import { HumanViewerService } from './human-viewer.service';
import type { HumanPrincipal } from '../identity/human-principal';
import type { OrganizationRole } from '../identity/identity.types';

const ORG = '00000000-0000-4000-8000-000000000001';
const OTHER_ORG = '00000000-0000-4000-8000-000000000002';
const THREAD = '11111111-1111-4111-8111-111111111111';

function principal(role: OrganizationRole): HumanPrincipal {
  return {
    kind: 'human',
    userId: 'user-1',
    email: 'a@example.test',
    displayName: 'A',
    organizationId: ORG,
    role,
    sessionId: 'sess-1',
    totpVerified: true,
  };
}

describe('HumanViewerService', () => {
  let threads: { findOne: jest.Mock; createQueryBuilder: jest.Mock; manager: { getRepository: jest.Mock } };
  let memberRepo: { count: jest.Mock; findOne: jest.Mock };
  let grants: { findOne: jest.Mock };
  let messaging: { getGrantedThread: jest.Mock; listHumanThreads: jest.Mock };
  let content: { readThread: jest.Mock };
  let assets: { linkedThreadIds: jest.Mock; download: jest.Mock };
  let audit: { record: jest.Mock };
  let activity: { project: jest.Mock };
  let service: HumanViewerService;
  const threadRow = { id: THREAD, tenantId: ORG, kind: 'dm' };

  beforeEach(() => {
    memberRepo = {
      count: jest.fn().mockResolvedValue(0),
      findOne: jest.fn().mockResolvedValue(null),
    };
    threads = {
      findOne: jest.fn().mockResolvedValue(threadRow),
      createQueryBuilder: jest.fn(),
      manager: { getRepository: jest.fn(() => memberRepo) },
    };
    grants = { findOne: jest.fn().mockResolvedValue(null) };
    messaging = {
      getGrantedThread: jest.fn().mockResolvedValue(
        { id: THREAD, kind: 'dm', members: [] }),
      listHumanThreads: jest.fn().mockResolvedValue(
        { data: [], total: 0, limit: 50, offset: 0 }),
    };
    content = {
      readThread: jest.fn().mockResolvedValue(
        { data: [], total: 0, limit: 50, offset: 0 }),
    };
    assets = {
      linkedThreadIds: jest.fn().mockResolvedValue([THREAD]),
      download: jest.fn().mockResolvedValue({ asset: {}, stream: {} }),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    activity = { project: jest.fn().mockResolvedValue({ data: [], total: 0, limit: 50, offset: 0 }) };
    service = new HumanViewerService(
      threads as never, grants as never, messaging as never,
      content as never, assets as never, audit as never, activity as never);
  });

  it('owner opens agent–agent Monitor by default, audited first', async () => {
    const result = await service.getConversation(
      principal('owner'), 'monitor', THREAD, {});
    expect(result.mode).toBe('monitor');
    expect(threads.findOne).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: THREAD, tenantId: ORG },
    }));
    expect(grants.findOne).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      actor: 'human:user-1',
      action: 'human.thread.monitor_read',
      targetId: THREAD,
      tenantId: ORG,
      metadata: expect.objectContaining({ access: 'owner-default' }),
    }));
    expect(audit.record.mock.invocationCallOrder[0])
      .toBeLessThan(content.readThread.mock.invocationCallOrder[0]);
    expect(content.readThread).toHaveBeenCalledWith(
      THREAD, { limit: 50, offset: 0 },
      {
        includeDispositions: true,
        viewer: expect.objectContaining({ kind: 'human', id: 'user-1' }),
      });
  });

  it('audit failure denies content (no read after failed audit)', async () => {
    audit.record.mockRejectedValue(new Error('audit down'));
    await expect(service.getConversation(
      principal('owner'), 'monitor', THREAD, {})).rejects.toThrow();
    expect(content.readThread).not.toHaveBeenCalled();
  });

  it('non-owner needs an active grant; revoked/expired reads as 404', async () => {
    await expect(service.getConversation(
      principal('participant'), 'monitor', THREAD, {}))
      .rejects.toMatchObject({ status: 404 });
    expect(content.readThread).not.toHaveBeenCalled();
    grants.findOne.mockResolvedValue({ id: 'grant-1' });
    const result = await service.getConversation(
      principal('monitor'), 'monitor', THREAD, {});
    expect(result.mode).toBe('monitor');
    expect(grants.findOne).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.arrayContaining([
        expect.objectContaining({
          organizationId: ORG, userId: 'user-1', threadId: THREAD,
        }),
      ]),
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ access: 'grant' }),
    }));
  });

  it('cross-tenant thread is a non-disclosing 404 even for owner', async () => {
    threads.findOne.mockResolvedValue(null);
    await expect(service.getConversation(
      { ...principal('owner'), organizationId: OTHER_ORG },
      'monitor', THREAD, {})).rejects.toMatchObject({ status: 404 });
    expect(content.readThread).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('monitor role cannot open Messages; participant list is membership-bound', async () => {
    expect(() => service.listMessagesThreads(principal('monitor'), {}))
      .toThrow(expect.objectContaining({ status: 403 }));
    await expect(service.getConversation(
      principal('monitor'), 'messages', THREAD, {}))
      .rejects.toMatchObject({ status: 403 });
    await expect(service.listMessagesThreads(principal('participant'), {}))
      .resolves.toEqual({ data: [], total: 0, limit: 50, offset: 0 });
    expect(messaging.listHumanThreads).toHaveBeenCalled();
    // Non-member participant conversation is a non-disclosing 404.
    await expect(service.getConversation(
      principal('participant'), 'messages', THREAD, {}))
      .rejects.toMatchObject({ status: 404 });
    // Member participant reads without dispositions.
    memberRepo.findOne.mockResolvedValue({ id: 'member-1' });
    const result = await service.getConversation(
      principal('participant'), 'messages', THREAD, {});
    expect(result.mode).toBe('messages');
    expect(content.readThread).toHaveBeenCalledWith(
      THREAD, { limit: 50, offset: 0 },
      { viewer: expect.objectContaining({ kind: 'human', id: 'user-1' }) });
  });

  it('owner Monitor default does not open a human-participant thread', async () => {
    memberRepo.count.mockResolvedValue(1);
    await expect(service.getConversation(
      principal('owner'), 'monitor', THREAD, {}))
      .rejects.toMatchObject({ status: 404 });
    expect(content.readThread).not.toHaveBeenCalled();
    grants.findOne.mockResolvedValue({ id: 'grant-1' });
    const result = await service.getConversation(
      principal('owner'), 'monitor', THREAD, {});
    expect(result.mode).toBe('monitor');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ access: 'grant' }),
    }));
  });

  it('monitor list is tenant-bound; grant filter only for non-owner', async () => {
    const conditions: string[] = [];
    const qb: Record<string, jest.Mock> = {};
    for (const method of [
      'where', 'andWhere', 'addSelect', 'orderBy', 'addOrderBy',
      'skip', 'take',
    ]) {
      qb[method] = jest.fn((...args: unknown[]) => {
        if (typeof args[0] === 'string') conditions.push(args[0]);
        return qb;
      });
    }
    qb.getCount = jest.fn().mockResolvedValue(1);
    qb.getMany = jest.fn().mockResolvedValue([threadRow]);
    threads.createQueryBuilder.mockReturnValue(qb);

    const ownerList = await service.listMonitorThreads(
      principal('owner'), {});
    expect(ownerList.total).toBe(1);
    expect(conditions.join('\n')).toContain('thread.tenant_id');
    expect(conditions.join('\n')).not.toContain('human_thread_grants');

    conditions.length = 0;
    await service.listMonitorThreads(principal('monitor'), {});
    expect(conditions.join('\n')).toContain('human_thread_grants');
    expect(conditions.join('\n')).toContain('revoked_at IS NULL');
  });

  it('asset download follows Monitor authority and audits', async () => {
    await expect(service.downloadAsset(principal('participant'), 'asset-1'))
      .rejects.toMatchObject({ status: 404 });
    expect(assets.download).not.toHaveBeenCalled();
    await service.downloadAsset(principal('owner'), 'asset-1');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'human.asset.download',
      metadata: expect.objectContaining({ access: 'owner-default' }),
    }));
    expect(assets.download).toHaveBeenCalledWith('asset-1', THREAD);
  });
});
