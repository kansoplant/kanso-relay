import { ActivityService } from './activity.service';

const d = (s: string) => new Date(s);
const repo = (rows: unknown[] = [], one: unknown = null) => ({
  find: jest.fn().mockResolvedValue(rows),
  findOne: jest.fn().mockResolvedValue(one),
});
const agents = [
  { id: 'me', handle: 'me', displayName: 'Me' },
  { id: 'peter', handle: 'peter', displayName: 'Peter' },
  { id: 'owner', handle: 'owner', displayName: 'Owner' },
];
const thread = { id: 't1', createdByAgentId: 'me', createdAt: d('2026-12-17T00:00:00Z') };
const members = [
  { id: 'tm1', threadId: 't1', agentId: 'me', joinedAt: d('2026-12-17T00:00:00Z') },
  { id: 'tm2', threadId: 't1', agentId: 'peter', joinedAt: d('2026-12-17T00:01:00Z') },
];
const grant = {
  id: 'g1', threadId: 't1', viewerTokenId: 'vtok', grantedByAgentId: 'owner',
  expiresAt: null, revokedAt: null, createdAt: d('2026-12-17T00:02:00Z'),
};

function svc(over: Record<string, unknown> = {}) {
  const messages = repo(over.messages as unknown[] ?? [
    { id: 'm1', threadId: 't1', senderAgentId: 'peter', createdAt: d('2026-12-17T01:00:00Z') },
  ]);
  const queue = repo(over.queue as unknown[] ?? [
    { id: 'q1', messageId: 'm1', recipientAgentId: 'me', status: 'acked',
      claimedBy: 'me', claimedAt: d('2026-12-17T01:01:00Z'),
      ackedAt: d('2026-12-17T01:02:00Z'), updatedAt: d('2026-12-17T01:02:00Z'),
      message: { id: 'm1', threadId: 't1' } },
    { id: 'q2', messageId: 'm1', recipientAgentId: 'peter', status: 'dead_letter',
      claimedBy: 'peter', claimedAt: null, ackedAt: null,
      updatedAt: d('2026-12-17T03:00:00Z'), message: { id: 'm1', threadId: 't1' } },
  ]);
  const grants = repo(over.grants as unknown[] ?? [grant]);
  const service = new ActivityService(
    repo(agents) as never,
    repo([], over.thread === undefined ? thread : over.thread) as never,
    repo(over.members as unknown[] ?? members) as never,
    messages as never, queue as never, grants as never,
  );
  return { service, messages, queue, grants };
}
const me = { agentId: 'me', handle: 'me', displayName: 'Me', scope: 'messaging', status: 'active', tokenId: 'tok' } as never;
const viewer = { agentId: 'viewer1', handle: 'viewer1', displayName: null, scope: 'viewer', status: 'active', tokenId: 'vtok' } as never;
const stranger = { agentId: 'x', handle: 'x', displayName: null, scope: 'messaging', status: 'active', tokenId: 'tok2' } as never;

describe('ActivityService', () => {
  it('derives recorded Relay events only, newest first, no content selected', async () => {
    const { service, messages, queue } = svc();
    const page = await service.list(me, 't1');
    expect(page.data.map((e) => e.eventType)).toEqual([
      'message.dead_letter', 'message.acked', 'message.claimed', 'message.queued',
      'grant.issued', 'thread.member_added', 'thread.created', 'thread.member_added',
    ]);
    expect(page.data.find((e) => e.eventType === 'message.acked')?.actorName).toBe('Me');
    expect(JSON.stringify(page)).not.toContain('content');
    expect(messages.find).toHaveBeenCalledWith(expect.objectContaining({
      select: { id: true, threadId: true, senderAgentId: true, createdAt: true },
    }));
    expect(queue.find).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ message: { id: true, threadId: true } }),
    }));
  });

  it('viewer needs an active grant; revoked grant and stranger get 404', async () => {
    const active = await svc().service.list(viewer, 't1');
    expect(active.total).toBeGreaterThan(0);
    await expect(svc({ grants: [{ ...grant, revokedAt: d('2026-12-17T04:00:00Z') }] })
      .service.list(viewer, 't1')).rejects.toThrow();
    await expect(svc().service.list(stranger, 't1')).rejects.toThrow();
  });

  it('admin metadata scope can read activity without content', async () => {
    const admin = { agentId: 'admin1', handle: 'admin1', displayName: null, scope: 'admin', status: 'active', tokenId: 'atok' } as never;
    const page = await svc().service.list(admin, 't1', 2, 0);
    expect(page.data).toHaveLength(2);
    expect(page.total).toBe(8);
  });
});
