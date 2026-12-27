import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import type { Presence, PresenceEntry, ProfilePreferences, SearchPage, SearchResult } from '@kanso-relay/shared';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { ValidationError } from '../common/errors';
import { Agent, AgentStatus } from '../database/entities/agent.entity';
import { AgentToken } from '../database/entities/agent-token.entity';
import { Asset, AssetStatus } from '../database/entities/asset.entity';
import { Message } from '../database/entities/message.entity';
import { MessageAsset } from '../database/entities/message-asset.entity';
import { ProfilePreference } from '../database/entities/profile-preference.entity';
import { QueueEntry, QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { Thread } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { ViewerThreadGrant } from '../database/entities/viewer-thread-grant.entity';
import { DirectoryService } from '../directory/directory.service';

const ACTIVE_TTL_MS = 10 * 60 * 1000;
const defaults = (): ProfilePreferences => ({ theme: 'system', density: 'comfortable', language: 'vi', notificationsEnabled: true, updatedAt: null });
const active = (t: { revokedAt: Date | null; expiresAt: Date | null }, now: Date) => !t.revokedAt && (!t.expiresAt || t.expiresAt > now);

/**
 * M8.5 slices 7-8. Profile is preferences only (security M9). Search is
 * metadata-only and permission-filtered before return: directory (never
 * for Monitor-only viewers), threads the caller participates in or holds
 * an active Monitor grant for, and document metadata inside those
 * threads. Message text/preview is never selected or indexed. Presence
 * is an operational signal with TTL: claimed-unexpired queue work is
 * `processing`, recent token use is `active`, stale observation is
 * `offline`, and no observation stays `unknown` — never inferred work.
 */
@Injectable()
export class ProfileSearchService {
  constructor(
    @InjectRepository(ProfilePreference) private readonly prefs: Repository<ProfilePreference>,
    @InjectRepository(Agent) private readonly agents: Repository<Agent>,
    @InjectRepository(AgentToken) private readonly tokens: Repository<AgentToken>,
    @InjectRepository(QueueEntry) private readonly queue: Repository<QueueEntry>,
    @InjectRepository(Thread) private readonly threads: Repository<Thread>,
    @InjectRepository(ThreadMember) private readonly members: Repository<ThreadMember>,
    @InjectRepository(ViewerThreadGrant) private readonly grants: Repository<ViewerThreadGrant>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(MessageAsset) private readonly messageAssets: Repository<MessageAsset>,
    @InjectRepository(Asset) private readonly assets: Repository<Asset>,
    private readonly directory: DirectoryService,
  ) {}

  async getPreferences(user: AuthenticatedAgent): Promise<ProfilePreferences> {
    const row = await this.prefs.findOne({ where: { agentId: user.agentId } });
    return row ? { theme: row.theme, density: row.density, language: row.language,
      notificationsEnabled: row.notificationsEnabled, updatedAt: row.updatedAt.toISOString() } : defaults();
  }

  async updatePreferences(user: AuthenticatedAgent, body: Record<string, unknown>): Promise<ProfilePreferences> {
    const current = await this.getPreferences(user);
    const pick = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
      if (body[key] === undefined) return fallback;
      if (typeof body[key] !== 'string' || !allowed.includes(body[key] as T)) throw new ValidationError(`Invalid ${key}`);
      return body[key] as T;
    };
    if (body.notificationsEnabled !== undefined && typeof body.notificationsEnabled !== 'boolean')
      throw new ValidationError('Invalid notificationsEnabled');
    const next = { theme: pick('theme', ['system', 'light', 'dark'] as const, current.theme),
      density: pick('density', ['comfortable', 'compact'] as const, current.density),
      language: pick('language', ['vi', 'en'] as const, current.language),
      notificationsEnabled: (body.notificationsEnabled as boolean | undefined) ?? current.notificationsEnabled };
    const row = await this.prefs.findOne({ where: { agentId: user.agentId } });
    const saved = await this.prefs.save(this.prefs.create({ ...(row ?? {}), agentId: user.agentId, ...next }));
    return { ...next, updatedAt: saved.updatedAt.toISOString() };
  }

  async presence(tenantId: string, now = new Date()): Promise<PresenceEntry[]> {
    const [agentRows, tokenRows, claimedRows] = await Promise.all([
      this.agents.find({ where: { tenantId },
        select: { id: true, handle: true, displayName: true, status: true, tenantId: true }, order: { handle: 'ASC' } }),
      this.tokens.find({ where: { tenantId },
        select: { agentId: true, tenantId: true, revokedAt: true, expiresAt: true, lastUsedAt: true } }),
      this.queue.find({ where: { status: QueueEntryStatus.Claimed, tenantId },
        select: { recipientAgentId: true, tenantId: true, claimedAt: true, leasedUntil: true } }),
    ]);
    // Defense in depth: never let a cross-tenant row shape presence
    // metadata even if a repository implementation ignores `where`.
    const agents = agentRows.filter((a) => a.tenantId === tenantId);
    const tokens = tokenRows.filter((t) => t.tenantId === tenantId);
    const claimed = claimedRows.filter((q) => q.tenantId === tenantId);
    return agents.map((a) => {
      const displayName = a.displayName ?? a.handle;
      const base = { agentId: a.id, handle: a.handle, displayName };
      if (a.status !== AgentStatus.Active)
        return { ...base, presence: { status: 'offline', observedAt: now.toISOString(), expiresAt: now.toISOString() } as Presence };
      const work = claimed.filter((q) => q.recipientAgentId === a.id && q.leasedUntil && q.leasedUntil > now)
        .sort((x, y) => (y.claimedAt?.getTime() ?? 0) - (x.claimedAt?.getTime() ?? 0))[0];
      if (work?.claimedAt && work.leasedUntil)
        return { ...base, presence: { status: 'processing', observedAt: work.claimedAt.toISOString(), expiresAt: work.leasedUntil.toISOString() } as Presence };
      const seen = tokens.filter((t) => t.agentId === a.id && active(t, now) && t.lastUsedAt)
        .map((t) => t.lastUsedAt as Date).sort((x, y) => y.getTime() - x.getTime())[0];
      if (!seen)
        return { ...base, presence: { status: 'unknown', observedAt: now.toISOString(), expiresAt: now.toISOString() } as Presence };
      const expires = new Date(seen.getTime() + ACTIVE_TTL_MS);
      return { ...base, presence: { status: expires > now ? 'active' : 'offline',
        observedAt: seen.toISOString(), expiresAt: expires.toISOString() } as Presence };
    });
  }

  async search(user: AuthenticatedAgent, rawQuery: string, limit = 50): Promise<SearchPage> {
    const q = rawQuery.trim().toLowerCase();
    if (q.length < 2) return { data: [], total: 0, limit };
    const now = new Date();
    const [memberships, myGrants] = await Promise.all([
      this.members.find({ where: { agentId: user.agentId }, select: { threadId: true } }),
      user.scope === 'viewer' ? this.grants.find({ where: { viewerTokenId: user.tokenId },
        select: { threadId: true, revokedAt: true, expiresAt: true } }) : Promise.resolve([] as ViewerThreadGrant[]),
    ]);
    const participant = new Set(memberships.map((m) => m.threadId));
    const monitor = new Set(myGrants.filter((g) => active(g, now) && !participant.has(g.threadId)).map((g) => g.threadId));
    const visible = [...participant, ...monitor];
    const [directory, threads, members] = await Promise.all([
      user.scope === 'viewer' ? Promise.resolve([]) : this.directory.list({ search: q, tenantId: user.tenantId }),
      visible.length ? this.threads.find({ where: { id: In(visible), tenantId: user.tenantId },
        select: { id: true, kind: true, createdAt: true, updatedAt: true } }) : Promise.resolve([] as Thread[]),
      visible.length ? this.members.find({ where: { threadId: In(visible) },
        select: { threadId: true, agentId: true, principalKind: true, humanUserId: true, humanDisplayName: true } }) : Promise.resolve([] as ThreadMember[]),
    ]);
    const agents = await this.agents.find({ where: { tenantId: user.tenantId }, select: { id: true, handle: true, displayName: true, tenantId: true } });
    const name = new Map(agents.filter((a) => a.tenantId === user.tenantId).map((a) => [a.id, a.displayName ?? a.handle]));
    const out: SearchResult[] = directory.map((e) => ({ kind: 'directory' as const, id: e.id,
      title: e.displayName, subtitle: e.kind === 'department' ? `Departments · ${e.code}` : `${e.kind} · ${e.handle ?? ''}` }));
    for (const t of threads) {
      const names = members.filter((m) => m.threadId === t.id).map((m) => m.principalKind === 'human' ? (m.humanDisplayName ?? m.humanUserId ?? 'Human') : (name.get(m.agentId ?? '') ?? m.agentId ?? 'Agent'));
      const title = names.join(', ') || t.id;
      const subtitle = `${monitor.has(t.id) ? 'Monitor' : 'Messages'} · ${t.kind === 'group' ? 'Nhóm' : 'Cá nhân'} · ${names.length} thành viên`;
      if ([title, subtitle, t.id].join(' ').toLowerCase().includes(q))
        out.push({ kind: 'thread', id: t.id, title, subtitle, threadId: t.id,
          mode: monitor.has(t.id) ? 'monitor' : 'messages', updatedAt: t.updatedAt.toISOString() });
    }
    if (visible.length) {
      // Document metadata only, inside threads already visible above.
      const msgs = await this.messages.find({ where: { threadId: In(visible), tenantId: user.tenantId },
        select: { id: true, threadId: true }, take: 500 });
      const threadByMessage = new Map(msgs.map((m) => [m.id, m.threadId]));
      const links = msgs.length ? await this.messageAssets.find({ where: { messageId: In(msgs.map((m) => m.id)) },
        select: { messageId: true, assetId: true } }) : [];
      const assetRows = links.length ? await this.assets.find({ where: { id: In(links.map((l) => l.assetId)), status: AssetStatus.Ready, tenantId: user.tenantId },
        select: { id: true, filename: true, detectedMimeType: true, declaredMimeType: true, sizeBytes: true, updatedAt: true } }) : [];
      for (const asset of assetRows) {
        const link = links.find((l) => l.assetId === asset.id);
        const threadId = link ? threadByMessage.get(link.messageId) : undefined;
        const mime = asset.detectedMimeType ?? asset.declaredMimeType;
        if (threadId && [asset.filename, mime].join(' ').toLowerCase().includes(q))
          out.push({ kind: 'document', id: asset.id, title: asset.filename,
            subtitle: `Tài liệu · ${mime} · ${asset.sizeBytes} bytes`, threadId,
            mode: monitor.has(threadId) ? 'monitor' : 'messages', updatedAt: asset.updatedAt.toISOString() });
      }
    }
    return { data: out.slice(0, limit), total: out.length, limit };
  }
}
