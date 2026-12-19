import { ProfileSearchService } from './profile-search.service';
import { AgentStatus } from '../database/entities/agent.entity';
import { QueueEntryStatus } from '../database/entities/queue-entry.entity';
const repo = (rows: unknown[] = []) => ({ find: jest.fn().mockResolvedValue(rows),
  findOne: jest.fn().mockResolvedValue(null), create: jest.fn((x: unknown) => x),
  save: jest.fn(async (x: Record<string, unknown>) => ({ ...x, updatedAt: new Date('2026-12-17T07:00:00Z') })) });
const user = { agentId: 'me', handle: 'me', scope: 'messaging', tokenId: 'tok', tenantId: '00000000-0000-4000-8000-000000000001' } as never;
function svc(over: Record<string, unknown> = {}) {
  const base: Record<string, unknown> = { prefs: repo(), agents: repo(), tokens: repo(), queue: repo(),
    threads: repo(), members: repo(), grants: repo(), messages: repo(), messageAssets: repo(), assets: repo(),
    directory: { list: jest.fn().mockResolvedValue([]) } };
  const v = { ...base, ...over };
  return new ProfileSearchService(v.prefs as never, v.agents as never, v.tokens as never, v.queue as never,
    v.threads as never, v.members as never, v.grants as never, v.messages as never,
    v.messageAssets as never, v.assets as never, v.directory as never);
}
describe('ProfileSearchService', () => {
  it('defaults and validates profile preferences', async () => {
    const s = svc();
    await expect(s.getPreferences(user)).resolves.toMatchObject({ theme: 'system', language: 'vi' });
    await expect(s.updatePreferences(user, { theme: 'dark', density: 'compact' }))
      .resolves.toMatchObject({ theme: 'dark', density: 'compact' });
    await expect(s.updatePreferences(user, { theme: 'neon' })).rejects.toThrow('Validation');
  });
  it('presence: processing from unexpired claim, active TTL, stale offline, unseen unknown', async () => {
    const now = new Date('2026-12-17T07:00:00Z');
    const T='00000000-0000-4000-8000-000000000001'; const OTHER='00000000-0000-4000-8000-000000000002';
    const agent = (id: string, tenantId=T) => ({ id, tenantId, handle: id, displayName: id, status: AgentStatus.Active });
    const s = svc({ agents: repo([agent('busy'), agent('fresh'), agent('stale'), agent('never'), agent('theirs',OTHER)]),
      tokens: repo([
        { agentId: 'fresh', tenantId: T, revokedAt: null, expiresAt: null, lastUsedAt: new Date('2026-12-17T06:55:00Z') },
        { agentId: 'stale', tenantId: T, revokedAt: null, expiresAt: null, lastUsedAt: new Date('2026-12-17T06:00:00Z') }]),
      queue: repo([{ recipientAgentId: 'busy', tenantId: T, status: QueueEntryStatus.Claimed,
        claimedAt: new Date('2026-12-17T06:59:00Z'), leasedUntil: new Date('2026-12-17T07:04:00Z') }]) });
    const rows = await s.presence(T, now);
    expect(rows.map((r) => [r.agentId, r.presence.status])).toEqual(
      [['busy', 'processing'], ['fresh', 'active'], ['stale', 'offline'], ['never', 'unknown']]);
  });
  it('search returns only visible thread/document metadata, no content fields', async () => {
    const messages = repo([{ id: 'm1', threadId: 't1' }]);
    const s = svc({
      members: repo([{ threadId: 't1', agentId: 'me' }, { threadId: 't1', agentId: 'peter' }]),
      threads: repo([{ id: 't1', kind: 'dm', createdAt: new Date(), updatedAt: new Date('2026-12-17T07:00:00Z') }]),
      agents: repo([{ id: 'me', tenantId: '00000000-0000-4000-8000-000000000001', handle: 'me', displayName: 'Me' }, { id: 'peter', tenantId: '00000000-0000-4000-8000-000000000001', handle: 'peter', displayName: 'Peter' }]),
      messages, messageAssets: repo([{ messageId: 'm1', assetId: 'a1' }]),
      assets: repo([{ id: 'a1', filename: 'peter-report.pdf', detectedMimeType: 'application/pdf',
        declaredMimeType: 'application/pdf', sizeBytes: '123', updatedAt: new Date('2026-12-17T07:00:00Z') }]),
    });
    const page = await s.search(user, 'peter');
    expect(page.data.map((r) => r.kind).sort()).toEqual(['document', 'thread']);
    // Participant thread/document open in Messages, never Monitor.
    expect(page.data.map((r) => r.mode)).toEqual(['messages', 'messages']);
    expect(JSON.stringify(page)).not.toMatch(/content|preview|snippet/);
    // Message query must project metadata only.
    expect(messages.find).toHaveBeenCalledWith(expect.objectContaining(
      { select: { id: true, threadId: true } }));
  });
  it('viewer search excludes directory and non-granted threads', async () => {
    const directory = { list: jest.fn().mockResolvedValue([{ kind: 'agent', id: 'x', displayName: 'Peter', handle: 'peter' }]) };
    const s = svc({ directory,
      grants: repo([{ threadId: 't2', revokedAt: new Date(), expiresAt: null }]),
      threads: repo([{ id: 't2', kind: 'dm', createdAt: new Date(), updatedAt: new Date() }]) });
    const viewer = { agentId: 'v', handle: 'v', scope: 'viewer', tokenId: 'vt', tenantId: '00000000-0000-4000-8000-000000000001' } as never;
    await expect(s.search(viewer, 'peter')).resolves.toMatchObject({ data: [], total: 0 });
    expect(directory.list).not.toHaveBeenCalled();
  });
  it('search tags Monitor-grant threads/documents with monitor mode', async () => {
    const members = { find: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
      where.agentId ? [{ threadId: 't3', agentId: 'v' }]
        : [{ threadId: 't2', agentId: 'peter' }, { threadId: 't3', agentId: 'peter' }]) };
    const s = svc({ members,
      grants: repo([{ threadId: 't2', revokedAt: null, expiresAt: null }]),
      threads: repo([
        { id: 't2', kind: 'dm', createdAt: new Date(), updatedAt: new Date() },
        { id: 't3', kind: 'dm', createdAt: new Date(), updatedAt: new Date() }]),
      agents: repo([{ id: 'peter', tenantId: '00000000-0000-4000-8000-000000000001', handle: 'peter', displayName: 'Peter' }]),
      messages: repo([{ id: 'm2', threadId: 't2' }]),
      messageAssets: repo([{ messageId: 'm2', assetId: 'a2' }]),
      assets: repo([{ id: 'a2', filename: 'peter-note.pdf', detectedMimeType: 'application/pdf',
        declaredMimeType: 'application/pdf', sizeBytes: '10', updatedAt: new Date() }]),
    });
    const viewer = { agentId: 'v', handle: 'v', scope: 'viewer', tokenId: 'vt', tenantId: '00000000-0000-4000-8000-000000000001' } as never;
    const page = await s.search(viewer, 'peter');
    const byId = Object.fromEntries(page.data.map((r) => [r.id, r.mode]));
    expect(byId).toEqual({ t2: 'monitor', t3: 'messages', a2: 'monitor' });
  });
});
