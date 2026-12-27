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
  const auditLogs = repo(over.auditLogs as unknown[] ?? []);
  const service = new ActivityService(
    repo(agents) as never,
    repo([], over.thread === undefined ? thread : over.thread) as never,
    repo(over.members as unknown[] ?? members) as never,
    messages as never, queue as never, grants as never, auditLogs as never,
    repo(over.dispositions as unknown[] ?? []) as never,
  );
  return { service, messages, queue, grants, auditLogs };
}
const me = { agentId: 'me', handle: 'me', displayName: 'Me', scope: 'messaging', status: 'active', tokenId: 'tok', tenantId: '00000000-0000-4000-8000-000000000001' } as never;
const viewer = { agentId: 'viewer1', handle: 'viewer1', displayName: null, scope: 'viewer', status: 'active', tokenId: 'vtok', tenantId: '00000000-0000-4000-8000-000000000001' } as never;
const stranger = { agentId: 'x', handle: 'x', displayName: null, scope: 'messaging', status: 'active', tokenId: 'tok2', tenantId: '00000000-0000-4000-8000-000000000001' } as never;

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
      select: { id: true, threadId: true, senderAgentId: true, senderPrincipalKind: true, senderHumanUserId: true, senderDisplayName: true, createdAt: true },
    }));
    expect(queue.find).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ message: { id: true, threadId: true } }),
    }));
  });

  it('disposition events are Monitor-only: member/admin hidden, grant visible', async () => {
    const over = {
      dispositions: [{
        id: 'd1', messageId: 'm1', recipientAgentId: 'me',
        disposition: 'quarantined', createdAt: d('2026-12-17T01:30:00Z'),
        message: { id: 'm1', threadId: 't1' },
      }],
    };
    const memberPage = await svc(over).service.list(me, 't1');
    expect(memberPage.data.some(
      (e) => e.eventType === 'message.quarantined')).toBe(false);
    const admin = { agentId: 'admin1', handle: 'admin1', displayName: null, scope: 'admin', status: 'active', tokenId: 'atok', tenantId: '00000000-0000-4000-8000-000000000001' } as never;
    const adminPage = await svc(over).service.list(admin, 't1');
    expect(adminPage.data.some(
      (e) => e.eventType === 'message.quarantined')).toBe(false);
    const monitorPage = await svc(over).service.list(viewer, 't1');
    const event = monitorPage.data.find(
      (e) => e.eventType === 'message.quarantined');
    expect(event?.actorId).toBe('me');
    expect(event?.objectId).toBe('m1');
  });

  it('viewer needs an active grant; revoked grant and stranger get 404', async () => {
    const active = await svc().service.list(viewer, 't1');
    expect(active.total).toBeGreaterThan(0);
    await expect(svc({ grants: [{ ...grant, revokedAt: d('2026-12-17T04:00:00Z') }] })
      .service.list(viewer, 't1')).rejects.toThrow();
    await expect(svc().service.list(stranger, 't1')).rejects.toThrow();
  });

  it('admin metadata scope can read activity without content', async () => {
    const admin = { agentId: 'admin1', handle: 'admin1', displayName: null, scope: 'admin', status: 'active', tokenId: 'atok', tenantId: '00000000-0000-4000-8000-000000000001' } as never;
    const page = await svc().service.list(admin, 't1', 2, 0);
    expect(page.data).toHaveLength(2);
    expect(page.total).toBe(8);
  });
});

describe('ActivityService membership lifecycle', () => {
  const auditRow = (id: string, action: string, subject: string, at: string) => ({
    id, action, createdAt: d(at),
    metadata: action.endsWith('_add') ? { addedAgentId: subject } : { removedAgentId: subject },
  });

  it('keeps removed-member history from the audit trail', async () => {
    const { service, auditLogs } = svc({
      members: [members[0]], messages: [], queue: [], grants: [],
      auditLogs: [
        auditRow('a2', 'thread.member_remove', 'peter', '2026-12-17T02:00:00Z'),
        auditRow('a1', 'thread.member_add', 'peter', '2026-12-17T00:01:00Z'),
      ],
    });
    const page = await service.list(me, 't1');
    const peter = page.data.filter((e) => e.actorId === 'peter');
    expect(peter.map((e) => e.eventType)).toEqual([
      'thread.member_removed', 'thread.member_added',
    ]);
    expect(auditLogs.find).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ targetType: 'thread', targetId: 't1' }),
      select: { id: true, action: true, metadata: true, createdAt: true },
    }));
  });

  it('shows an initial member join before their removal, once', async () => {
    const { service } = svc({
      members: [members[0]], messages: [], queue: [], grants: [],
      auditLogs: [auditRow('a1', 'thread.member_remove', 'peter', '2026-12-17T02:00:00Z')],
    });
    const page = await service.list(me, 't1');
    const peter = page.data.filter((e) => e.actorId === 'peter');
    expect(peter.map((e) => [e.eventType, e.occurredAt])).toEqual([
      ['thread.member_removed', '2026-12-17T02:00:00.000Z'],
      ['thread.member_added', '2026-12-17T00:00:00.000Z'],
    ]);
  });

  it('does not synthesize an initial join when audit history is truncated', async () => {
    const filler = Array.from({ length: 200 }, (_, i) => auditRow(
      `f${i}`, 'thread.member_add', `agent${i}`, '2026-12-17T01:00:00Z',
    ));
    const { service, auditLogs } = svc({
      members: [members[0]], messages: [], queue: [], grants: [],
      auditLogs: [
        auditRow('a1', 'thread.member_remove', 'peter', '2026-12-17T02:00:00Z'),
        ...filler,
      ],
    });
    const page = await service.list(me, 't1', 500);
    expect(page.data.filter((e) => e.actorId === 'peter')
      .map((e) => e.eventType)).toEqual(['thread.member_removed']);
    expect(auditLogs.find).toHaveBeenCalledWith(expect.objectContaining({ take: 201 }));
  });

  it('does not duplicate the join of a re-added current member', async () => {
    const { service } = svc({
      members: [members[0], { ...members[1], joinedAt: d('2026-12-17T03:00:00Z') }],
      messages: [], queue: [], grants: [],
      auditLogs: [
        auditRow('a3', 'thread.member_add', 'peter', '2026-12-17T03:00:01Z'),
        auditRow('a2', 'thread.member_remove', 'peter', '2026-12-17T02:00:00Z'),
        auditRow('a1', 'thread.member_add', 'peter', '2026-12-17T00:01:00Z'),
      ],
    });
    const page = await service.list(me, 't1');
    expect(page.data.filter((e) => e.actorId === 'peter')
      .map((e) => e.eventType)).toEqual([
      'thread.member_added', 'thread.member_removed', 'thread.member_added',
    ]);
  });
});

describe('ActivityService deterministic ordering/pagination', () => {
  it('same-timestamp events order stably; pages concat without dup/skip', async () => {
    const at = d('2026-12-17T01:00:00Z');
    const messages = Array.from({ length: 5 }, (_, i) => ({
      id: `m${i}`, threadId: 't1', senderAgentId: 'peter', createdAt: at,
    }));
    const { service } = svc({ messages, queue: [], grants: [] });
    const all = await service.list(me, 't1', 100, 0);
    const again = await service.list(me, 't1', 100, 0);
    expect(again.data).toEqual(all.data);
    const pages = [];
    for (let offset = 0; offset < all.total; offset += 2) {
      pages.push(...(await service.list(me, 't1', 2, offset)).data);
    }
    expect(pages).toEqual(all.data);
    const beyond = await service.list(me, 't1', 2, all.total + 10);
    expect(beyond.data).toEqual([]);
    expect(beyond.total).toBe(all.total);
    // Tie-break: same instant -> eventType, then objectId ascending.
    const tied = all.data.filter((e) => e.occurredAt === at.toISOString());
    expect(tied.map((e) => e.objectId)).toEqual(
      [...tied.map((e) => e.objectId)].sort());
  });
});
