import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import type { NotificationFilter, NotificationPage, RelayNotification } from '@kanso-relay/shared';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { Agent } from '../database/entities/agent.entity';
import { Message } from '../database/entities/message.entity';
import { NotificationRead } from '../database/entities/notification-read.entity';
import { QueueEntry, QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { ViewerThreadGrant } from '../database/entities/viewer-thread-grant.entity';
import { NotFoundError } from '../common/errors';

const MAX_EVENTS = 200;
const activeGrant = (g: ViewerThreadGrant, now: Date) => !g.revokedAt && (!g.expiresAt || g.expiresAt > now);

/**
 * M8.5 Slice 5 notifications: derived at read time from real Relay
 * records only (messages, Monitor grants, dead-letter queue entries).
 * No message content/preview is returned. Monitor message events are
 * included only while the grant is active, so revocation/expiry hides
 * them immediately; grant lifecycle events remain metadata-only.
 * Read markers are per identity and separate from delivery ACK.
 */
@Injectable()
export class NotificationsService {
  constructor(
    @InjectRepository(Agent) private readonly agents: Repository<Agent>,
    @InjectRepository(ThreadMember) private readonly members: Repository<ThreadMember>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(QueueEntry) private readonly queue: Repository<QueueEntry>,
    @InjectRepository(ViewerThreadGrant) private readonly grants: Repository<ViewerThreadGrant>,
    @InjectRepository(NotificationRead) private readonly reads: Repository<NotificationRead>,
  ) {}

  private async derive(user: AuthenticatedAgent): Promise<RelayNotification[]> {
    const now = new Date();
    const memberships = await this.members.find({ where: { agentId: user.agentId } });
    const participant = new Set(memberships.map((m) => m.threadId));
    const myGrants = user.scope === 'viewer'
      ? await this.grants.find({ where: { viewerTokenId: user.tokenId, tenantId: user.tenantId } }) : [];
    const monitorThreads = new Set(myGrants.filter((g) => activeGrant(g, now) && !participant.has(g.threadId)).map((g) => g.threadId));
    const threadIds = [...participant, ...monitorThreads];
    const [messages, dead, agents, readRows] = await Promise.all([
      threadIds.length ? this.messages.find({
        where: { threadId: In(threadIds), tenantId: user.tenantId }, order: { createdAt: 'DESC' }, take: MAX_EVENTS,
        select: { id: true, threadId: true, senderAgentId: true, senderPrincipalKind: true, senderHumanUserId: true, senderDisplayName: true, createdAt: true },
      }) : Promise.resolve([] as Message[]),
      // Metadata projection only: never load message content columns
      // for dead-letter notifications (viewer scope gets none at all).
      user.scope === 'viewer' ? Promise.resolve([] as QueueEntry[]) : this.queue.find({
        where: { status: QueueEntryStatus.DeadLetter, tenantId: user.tenantId }, relations: { message: true },
        select: { id: true, messageId: true, recipientAgentId: true, updatedAt: true,
          message: { id: true, threadId: true, senderAgentId: true } },
        order: { updatedAt: 'DESC' }, take: MAX_EVENTS,
      }),
      this.agents.find({ select: { id: true, handle: true, displayName: true } }), this.reads.find({ where: { agentId: user.agentId } }),
    ]);
    const name = new Map(agents.map((a) => [a.id, a.displayName ?? a.handle]));
    const readAt = new Map(readRows.map((r) => [r.notificationKey, r.readAt.toISOString()]));
    const out: RelayNotification[] = [];
    for (const m of messages) {
      const monitor = monitorThreads.has(m.threadId);
      if (!monitor && !participant.has(m.threadId)) continue;
      if (!monitor && m.senderAgentId === user.agentId) continue;
      const id = `message.queued:${m.id}`;
      out.push({ id, eventType: 'message.queued', category: monitor ? 'monitor' : 'messages',
        actorId: m.senderHumanUserId ?? m.senderAgentId ?? 'system',
        actorName: m.senderPrincipalKind === 'human'
          ? (m.senderDisplayName ?? m.senderHumanUserId ?? 'Human')
          : (name.get(m.senderAgentId ?? '') ?? m.senderAgentId ?? 'Relay'),
        threadId: m.threadId, objectId: m.id, occurredAt: m.createdAt.toISOString(), readAt: readAt.get(id) ?? null });
    }
    for (const g of myGrants) {
      const actorId = g.grantedByAgentId ?? 'owner';
      const base = { category: 'monitor' as const, actorId, actorName: name.get(actorId) ?? 'Owner', threadId: g.threadId, objectId: g.id };
      const issued = `grant.issued:${g.id}`;
      out.push({ ...base, id: issued, eventType: 'grant.issued', occurredAt: g.createdAt.toISOString(), readAt: readAt.get(issued) ?? null });
      if (g.revokedAt) { const id = `grant.revoked:${g.id}`;
        out.push({ ...base, id, eventType: 'grant.revoked', occurredAt: g.revokedAt.toISOString(), readAt: readAt.get(id) ?? null }); }
      else if (g.expiresAt && g.expiresAt <= now) { const id = `grant.expired:${g.id}`;
        out.push({ ...base, id, eventType: 'grant.expired', occurredAt: g.expiresAt.toISOString(), readAt: readAt.get(id) ?? null }); }
    }
    for (const q of dead) {
      const mine = q.recipientAgentId === user.agentId || q.message?.senderAgentId === user.agentId;
      if (user.scope !== 'admin' && !mine) continue;
      if (user.scope === 'viewer') continue;
      const id = `message.dead_letter:${q.id}`;
      out.push({ id, eventType: 'message.dead_letter', category: 'system', actorId: q.recipientAgentId,
        actorName: name.get(q.recipientAgentId) ?? q.recipientAgentId, threadId: q.message?.threadId,
        objectId: q.messageId, occurredAt: q.updatedAt.toISOString(), readAt: readAt.get(id) ?? null });
    }
    return out.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, MAX_EVENTS);
  }

  async list(user: AuthenticatedAgent, filter: NotificationFilter = 'all', limit = 50, offset = 0): Promise<NotificationPage> {
    const all = await this.derive(user);
    const visible = all.filter((n) => filter === 'all' || (filter === 'unread' ? !n.readAt : n.category === filter));
    return { data: visible.slice(offset, offset + limit), total: visible.length,
      unreadCount: all.filter((n) => !n.readAt).length, limit, offset };
  }

  async markRead(user: AuthenticatedAgent, id: string): Promise<{ id: string; readAt: string }> {
    const found = (await this.derive(user)).find((n) => n.id === id);
    if (!found) throw new NotFoundError('Notification not found or no longer visible');
    const readAt = found.readAt ?? new Date().toISOString();
    if (!found.readAt) await this.reads.save(this.reads.create({ agentId: user.agentId, notificationKey: id, readAt: new Date(readAt) }));
    return { id, readAt };
  }

  async markAllRead(user: AuthenticatedAgent): Promise<{ marked: number; unreadCount: number }> {
    const unread = (await this.derive(user)).filter((n) => !n.readAt);
    const now = new Date();
    if (unread.length) await this.reads.save(unread.map((n) => this.reads.create({ agentId: user.agentId, notificationKey: n.id, readAt: now })));
    return { marked: unread.length, unreadCount: 0 };
  }
}
