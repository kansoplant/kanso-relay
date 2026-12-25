import './test-env';
import { DataSource } from 'typeorm';
import { Agent } from '../src/database/entities/agent.entity';
import { Thread, ThreadKind } from '../src/database/entities/thread.entity';
import { ThreadMember } from '../src/database/entities/thread-member.entity';
import { ViewerThreadGrant } from '../src/database/entities/viewer-thread-grant.entity';
import { ViewerToken } from '../src/database/entities/viewer-token.entity';
import { ViewerService } from '../src/viewer/viewer.service';
import { dropTestDb, resetTestDb } from './test-db';
import { restoreTestEnv } from './test-env';

describe('M8 Monitor thread listing (integration, real PostgreSQL)', () => {
  let ds: DataSource;

  beforeAll(async () => {
    ds = await resetTestDb();
  }, 60_000);

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    await dropTestDb();
    restoreTestEnv();
  }, 60_000);

  it('paginates granted non-participant threads ordered by thread creation', async () => {
    const agents = ds.getRepository(Agent);
    const [viewerAgent, participant] = await agents.save([
      agents.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'monitor-viewer', displayName: 'Viewer' }),
      agents.create({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'monitor-participant', displayName: 'Participant' }),
    ]);
    const tokens = ds.getRepository(ViewerToken);
    const token = await tokens.save(tokens.create({
      tenantId: '00000000-0000-4000-8000-000000000001',
      agentId: viewerAgent.id,
      tokenHash: 'a'.repeat(64),
      tokenPrefix: 'kv_test',
      revokedAt: null,
      expiresAt: null,
      lastUsedAt: null,
    }));
    const threads = ds.getRepository(Thread);
    const thread = await threads.save(threads.create({ tenantId: '00000000-0000-4000-8000-000000000001', kind: ThreadKind.Group }));
    const members = ds.getRepository(ThreadMember);
    await members.save(members.create({ threadId: thread.id, agentId: participant.id }));
    const grants = ds.getRepository(ViewerThreadGrant);
    await grants.save(grants.create({
      tenantId: '00000000-0000-4000-8000-000000000001',
      viewerTokenId: token.id,
      threadId: thread.id,
      grantedByAgentId: viewerAgent.id,
      reason: 'Monitor regression test',
      expiresAt: null,
      revokedAt: null,
    }));
    const messaging = {
      getGrantedThread: jest.fn(async (threadId: string) => ({ id: threadId })),
    };
    const service = new ViewerService(
      grants,
      tokens,
      members,
      messaging as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const result = await service.listMonitorThreads(
      {
        agentId: viewerAgent.id,
        handle: viewerAgent.handle,
        displayName: viewerAgent.displayName,
        title: viewerAgent.title,
        scope: 'viewer',
        status: viewerAgent.status,
        tokenId: token.id,
        tenantId: '00000000-0000-4000-8000-000000000001',
      },
      { limit: '1', offset: '0', kind: 'group' },
    );

    expect(result).toEqual({
      data: [{ id: thread.id }],
      total: 1,
      limit: 1,
      offset: 0,
    });
    expect(messaging.getGrantedThread).toHaveBeenCalledWith(thread.id);
  });
});
