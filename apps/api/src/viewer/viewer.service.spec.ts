import { NotFoundError } from '../common/errors';
import { ViewerService } from './viewer.service';

describe('ViewerService content authorization', () => {
  const viewer = {
    agentId: 'human-agent-id', handle: 'human', displayName: null, title: null,
    scope: 'viewer' as const, status: 'active' as never, tokenId: 'viewer-token-id', tenantId: '00000000-0000-4000-8000-000000000001',
  };
  const thread = { id: 'thread-id', kind: 'dm', members: [] } as never;
  let service: ViewerService;
  let members: { findOne: jest.Mock };
  let grants: { findOne: jest.Mock; createQueryBuilder: jest.Mock };
  let messaging: { getThread: jest.Mock; getThreadAsAdmin: jest.Mock; getGrantedThread: jest.Mock; listThreads: jest.Mock };
  let content: { readThread: jest.Mock };
  let assets: { linkedThreadIds: jest.Mock; download: jest.Mock };
  let audit: { record: jest.Mock };

  beforeEach(() => {
    members = { findOne: jest.fn().mockResolvedValue(null) };
    grants = {
      findOne: jest.fn().mockResolvedValue({ id: 'grant-id' }),
      createQueryBuilder: jest.fn(),
    };
    messaging = {
      getThread: jest.fn().mockResolvedValue(thread),
      getThreadAsAdmin: jest.fn().mockResolvedValue(thread),
      getGrantedThread: jest.fn().mockResolvedValue(thread),
      listThreads: jest.fn().mockResolvedValue({ data: [thread], total: 1, limit: 50, offset: 0 }),
    };
    content = { readThread: jest.fn().mockResolvedValue({ data: [], total: 0, limit: 50, offset: 0 }) };
    assets = { linkedThreadIds: jest.fn().mockResolvedValue(['thread-id']), download: jest.fn().mockResolvedValue({}) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new ViewerService(
      grants as never, {} as never, members as never, messaging as never,
      content as never, assets as never, audit as never,
    );
  });

  it('lists Monitor threads through the thread relation for paginated ordering', async () => {
    const conditions: string[] = [];
    const qb: Record<string, jest.Mock> = {};
    for (const method of ['innerJoinAndSelect', 'where', 'andWhere', 'addSelect', 'orderBy', 'addOrderBy', 'skip', 'take']) {
      qb[method] = jest.fn((...args: unknown[]) => {
        if (typeof args[0] === 'string') conditions.push(args[0]);
        if (typeof args[2] === 'string') conditions.push(args[2]);
        return qb;
      });
    }
    qb.getCount = jest.fn().mockResolvedValue(1);
    qb.getMany = jest.fn().mockResolvedValue([{ threadId: 'thread-id' }]);
    grants.createQueryBuilder.mockReturnValue(qb);

    const result = await service.listMonitorThreads(viewer, { limit: '1', offset: '0' });

    expect(grants.createQueryBuilder).toHaveBeenCalledWith('viewerGrant');
    expect(conditions).toContain('viewerGrant.thread');
    expect(conditions.join('\n')).toContain('MAX(m.created_at)'); // latest activity first
    expect(conditions.join('\n')).toContain('viewerGrant.viewer_token_id');
    // Granted-viewer projection carries display names; admin path is not used.
    expect(messaging.getGrantedThread).toHaveBeenCalledWith('thread-id');
    expect(messaging.getThreadAsAdmin).not.toHaveBeenCalled();
    expect(result).toEqual({ data: [thread], total: 1, limit: 1, offset: 0 });
  });

  it('returns Monitor content only for a non-member with this token’s active grant', async () => {
    const result = await service.getConversation(viewer, 'monitor', 'thread-id', {});
    expect(grants.findOne).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.arrayContaining([
        expect.objectContaining({ viewerTokenId: 'viewer-token-id', threadId: 'thread-id' }),
      ]),
    }));
    expect(messaging.getGrantedThread).toHaveBeenCalledWith('thread-id');
    expect(messaging.getThreadAsAdmin).not.toHaveBeenCalled();
    expect(content.readThread).toHaveBeenCalledWith(
      'thread-id', { limit: 50, offset: 0 },
      { includeDispositions: true });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'viewer.thread.monitor_read' }));
    expect(result.mode).toBe('monitor');
  });

  it('does not decrypt when the Monitor grant is missing', async () => {
    grants.findOne.mockResolvedValue(null);
    await expect(service.getConversation(viewer, 'monitor', 'thread-id', {})).rejects.toBeInstanceOf(NotFoundError);
    expect(content.readThread).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('rejects Monitor for a participant even when a grant exists', async () => {
    members.findOne.mockResolvedValue({ agentId: viewer.agentId });
    await expect(service.getConversation(viewer, 'monitor', 'thread-id', {})).rejects.toBeInstanceOf(NotFoundError);
    expect(content.readThread).not.toHaveBeenCalled();
  });

  it('uses membership authorization for Messages and audits before content read', async () => {
    await service.getConversation(viewer, 'messages', 'thread-id', {});
    expect(messaging.getThread).toHaveBeenCalledWith(viewer.agentId, 'thread-id', { includeDisplayNames: true });
    // Participant/Messages projection hides dispositions (Monitor-only).
    expect(content.readThread).toHaveBeenCalledWith(
      'thread-id', { limit: 50, offset: 0 },
      { includeDispositions: false });
    expect(grants.findOne).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'viewer.thread.read' }));
    expect(audit.record.mock.invocationCallOrder[0]).toBeLessThan(content.readThread.mock.invocationCallOrder[0]);
  });

  it('projects display names for participant thread lists', async () => {
    await service.listParticipantThreads(viewer, {});
    expect(messaging.listThreads).toHaveBeenCalledWith(
      viewer.agentId,
      { limit: 50, offset: 0, kind: undefined },
      { includeDisplayNames: true },
    );
  });

  it('audits an authorized asset read and denies unlinked/ungranted assets', async () => {
    await service.downloadAsset(viewer, 'asset-id');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'viewer.asset.download' }));
    expect(assets.download).toHaveBeenCalledWith('asset-id', 'thread-id');
    members.findOne.mockResolvedValue(null);
    grants.findOne.mockResolvedValue(null);
    await expect(service.downloadAsset(viewer, 'private-asset-id')).rejects.toBeInstanceOf(NotFoundError);
  });
});
