import { NotificationsService } from './notifications.service';
const repo = (rows: unknown[] = []) => ({ find: jest.fn().mockResolvedValue(rows), create: jest.fn((x: unknown) => x), save: jest.fn(async (x: unknown) => x) });
const d = (s: string) => new Date(s);
function svc(over: Record<string, unknown> = {}) {
  const reads = (over.reads as ReturnType<typeof repo>) ?? repo([]);
  const queue = repo(over.queue as unknown[] ?? [{ id: 'q1', messageId: 'm1', recipientAgentId: 'me', status: 'dead_letter', updatedAt: d('2026-12-17T04:00:00Z'), message: { threadId: 't1', senderAgentId: 'peter' } }]);
  return { reads, queue, service: new NotificationsService(
    repo([{ id: 'me', handle: 'me', displayName: 'Me' }, { id: 'peter', handle: 'peter', displayName: 'Peter' }, { id: 'owner', handle: 'owner', displayName: 'Owner' }]) as never,
    repo(over.members as unknown[] ?? [{ threadId: 't1', agentId: 'me' }]) as never,
    repo(over.messages as unknown[] ?? [
      { id: 'm1', threadId: 't1', senderAgentId: 'peter', createdAt: d('2026-12-17T01:00:00Z') },
      { id: 'm2', threadId: 't1', senderAgentId: 'me', createdAt: d('2026-12-17T02:00:00Z') },
      { id: 'm3', threadId: 't2', senderAgentId: 'peter', createdAt: d('2026-12-17T03:00:00Z') }]) as never,
    queue as never,
    repo(over.grants as unknown[] ?? []) as never, reads as never) };
}
const me = { agentId: 'me', handle: 'me', displayName: 'Me', scope: 'messaging', status: 'active', tokenId: 'tok', tenantId: '00000000-0000-4000-8000-000000000001' } as never;
describe('NotificationsService', () => {
  it('derives participant message + dead-letter Relay events, no own message/content', async () => {
    const { service } = svc(); const page = await service.list(me);
    expect(page.unreadCount).toBe(2);
    expect(page.data.map((n) => n.eventType)).toEqual(['message.dead_letter', 'message.queued']);
    expect(JSON.stringify(page)).not.toContain('content');
    expect((await service.list(me, 'system')).data).toHaveLength(1);
    const q2 = svc(); await q2.service.list(me);
    expect(q2.queue.find).toHaveBeenCalledWith(expect.objectContaining({
      select: { id: true, messageId: true, recipientAgentId: true, updatedAt: true,
        message: { id: true, threadId: true, senderAgentId: true } } }));
  });
  it('monitor events only while grant active; revoked grant hides thread messages', async () => {
    const viewer = { agentId: 'me', handle: 'me', displayName: 'Me', scope: 'viewer', status: 'active', tokenId: 'vtok', tenantId: '00000000-0000-4000-8000-000000000001' } as never;
    const grant = { id: 'g1', viewerTokenId: 'vtok', threadId: 't2', grantedByAgentId: 'owner', expiresAt: null, revokedAt: null, createdAt: d('2026-12-17T00:00:00Z') };
    const active = await svc({ members: [], grants: [grant] }).service.list(viewer, 'monitor');
    expect(active.data.map((n) => n.eventType)).toEqual(['message.queued', 'grant.issued']);
    const revoked = await svc({ members: [], grants: [{ ...grant, revokedAt: d('2026-12-17T05:00:00Z') }] }).service.list(viewer, 'monitor');
    expect(revoked.data.map((n) => n.eventType)).toEqual(['grant.revoked', 'grant.issued']);
    await expect(svc({ members: [], grants: [{ ...grant, revokedAt: d('2026-12-17T05:00:00Z') }] }).service.markRead(viewer, 'message.queued:m3')).rejects.toThrow();
  });
  it('read markers persist per identity and mark-all clears unread', async () => {
    const reads = repo([]); const { service } = svc({ reads });
    await service.markRead(me, 'message.queued:m1');
    expect(reads.save).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'me', notificationKey: 'message.queued:m1' }));
    expect(await service.markAllRead(me)).toEqual({ marked: 2, unreadCount: 0 });
  });
});
