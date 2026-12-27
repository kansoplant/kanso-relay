import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import type { ActivityEvent, ActivityPage } from '@kanso-relay/shared';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { NotFoundError } from '../common/errors';
import { Agent } from '../database/entities/agent.entity';
import { AuditLog } from '../database/entities/audit-log.entity';
import { Message } from '../database/entities/message.entity';
import { QueueEntry, QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { MessageDispositionRecord } from '../database/entities/message-disposition.entity';
import { Thread } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { ViewerThreadGrant } from '../database/entities/viewer-thread-grant.entity';

const MAX_ROWS = 200;
const activeGrant = (g: ViewerThreadGrant, now: Date) =>
  !g.revokedAt && (!g.expiresAt || g.expiresAt > now);

/**
 * M8.5 Activity: per-thread rows derived only from recorded Relay
 * metadata (thread/member/message/queue/grant timestamps and the
 * membership audit trail, so removed members keep their history). Message
 * content columns are never selected. ACK/claim are transport events
 * only and never imply work acceptance or completion.
 *
 * Access: participant, viewer with an active grant for this thread,
 * or admin metadata scope. Everyone else gets 404 so thread existence
 * is not leaked. A viewer sees only their own grant lifecycle rows.
 */
@Injectable()
export class ActivityService {
  constructor(
    @InjectRepository(Agent) private readonly agents: Repository<Agent>,
    @InjectRepository(Thread) private readonly threads: Repository<Thread>,
    @InjectRepository(ThreadMember) private readonly members: Repository<ThreadMember>,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    @InjectRepository(QueueEntry) private readonly queue: Repository<QueueEntry>,
    @InjectRepository(ViewerThreadGrant) private readonly grants: Repository<ViewerThreadGrant>,
    @InjectRepository(AuditLog) private readonly auditLogs: Repository<AuditLog>,
    @InjectRepository(MessageDispositionRecord)
    private readonly dispositions: Repository<MessageDispositionRecord>,
  ) {}

  async list(user: AuthenticatedAgent, threadId: string, limit = 50, offset = 0): Promise<ActivityPage> {
    const now = new Date();
    const [thread, members, grants] = await Promise.all([
      this.threads.findOne({
        where: { id: threadId, tenantId: user.tenantId },
        select: { id: true, createdByAgentId: true, createdByPrincipalKind: true, createdByHumanUserId: true, createdAt: true },
      }),
      this.members.find({
        where: { threadId },
        select: { id: true, threadId: true, agentId: true, joinedAt: true },
      }),
      this.grants.find({
        where: user.scope === 'viewer'
          ? { threadId, viewerTokenId: user.tokenId }
          : { threadId },
        select: {
          id: true, threadId: true, grantedByAgentId: true,
          expiresAt: true, revokedAt: true, createdAt: true,
        },
      }),
    ]);
    const participant = members.some((m) => m.agentId === user.agentId);
    const granted = user.scope === 'viewer' && grants.some((g) => activeGrant(g, now));
    if (!thread || !(participant || granted || user.scope === 'admin')) {
      throw new NotFoundError('Thread not found');
    }

    const grantEvents: ActivityEvent[] = [];
    for (const g of grants) {
      const base = { actorId: g.grantedByAgentId ?? 'system', actorName: g.grantedByAgentId ? '' : 'Owner', threadId, objectId: g.id };
      grantEvents.push({ ...base, eventType: 'grant.issued', occurredAt: g.createdAt.toISOString() });
      if (g.revokedAt) grantEvents.push({ ...base, eventType: 'grant.revoked', occurredAt: g.revokedAt.toISOString() });
      else if (g.expiresAt && g.expiresAt <= now) {
        grantEvents.push({ ...base, eventType: 'grant.expired', occurredAt: g.expiresAt.toISOString() });
      }
    }
    // Disposition events are Monitor-only: only an active viewer
    // grant counts; participants and admin metadata scope hide them.
    return this.project(
      thread, user.tenantId, grantEvents, limit, offset, granted);
  }

  /**
   * Metadata projection for an already-authorized thread read.
   * Callers own authorization (and, on the human route, the audit
   * write) BEFORE calling this: no content columns are selected,
   * and grant lifecycle events are supplied by the caller's own
   * grant store so viewer-token and human grants never mix.
   */
  async project(
    thread: { id: string; createdByAgentId: string | null; createdByPrincipalKind?: string | null; createdByHumanUserId?: string | null; createdAt: Date },
    tenantId: string,
    grantEvents: ActivityEvent[],
    limit = 50,
    offset = 0,
    includeDispositions = false,
  ): Promise<ActivityPage> {
    const threadId = thread.id;
    const [messages, queue, agents, membershipAuditRows, members, dispositionRows] = await Promise.all([
      this.messages.find({
        where: { threadId, tenantId },
        // id tie-breaker before the cap: tied cutoff rows must
        // select deterministically (see human grant query).
        order: { createdAt: 'DESC', id: 'DESC' }, take: MAX_ROWS,
        select: { id: true, threadId: true, senderAgentId: true, senderPrincipalKind: true, senderHumanUserId: true, senderDisplayName: true, createdAt: true },
      }),
      this.queue.find({
        where: { message: { threadId } }, relations: { message: true },
        order: { updatedAt: 'DESC', id: 'DESC' }, take: MAX_ROWS,
        select: {
          id: true, messageId: true, recipientAgentId: true, status: true,
          claimedBy: true, claimedAt: true, ackedAt: true, updatedAt: true,
          message: { id: true, threadId: true },
        },
      }),
      this.agents.find({ select: { id: true, handle: true, displayName: true } }),
      this.auditLogs.find({
        where: {
          targetType: 'thread', targetId: threadId,
          action: In(['thread.member_add', 'thread.member_remove']),
        },
        // One extra row tells us whether older membership history was
        // truncated; without it a removal whose add fell outside the
        // window would look like an initial member.
        order: { createdAt: 'DESC', id: 'DESC' }, take: MAX_ROWS + 1,
        select: { id: true, action: true, metadata: true, createdAt: true },
      }),
      this.members.find({
        where: { threadId },
        select: { id: true, threadId: true, agentId: true, joinedAt: true },
      }),
      includeDispositions
        ? this.dispositions.find({
          where: { message: { threadId } }, relations: { message: true },
          order: { createdAt: 'DESC', id: 'DESC' }, take: MAX_ROWS,
          select: {
            id: true, messageId: true, recipientAgentId: true,
            disposition: true, createdAt: true,
            message: { id: true, threadId: true },
          },
        })
        : Promise.resolve([]),
    ]);
    const name = new Map(agents.map((a) => [a.id, a.displayName ?? a.handle]));
    const actor = (id: string | null | undefined, fallback = 'Relay') => ({
      actorId: id ?? 'system',
      actorName: id ? (name.get(id) ?? id) : fallback,
    });
    const out: ActivityEvent[] = [];
    const creatorMember = members.find((m) =>
      thread.createdByPrincipalKind === 'human'
        ? m.humanUserId === thread.createdByHumanUserId
        : m.agentId === thread.createdByAgentId);
    out.push({
      eventType: 'thread.created',
      ...(thread.createdByPrincipalKind === 'human' && thread.createdByHumanUserId
        ? { actorId: thread.createdByHumanUserId, actorName: creatorMember?.humanDisplayName ?? thread.createdByHumanUserId }
        : actor(thread.createdByAgentId)),
      threadId, objectId: thread.id, occurredAt: thread.createdAt.toISOString(),
    });
    // Membership lifecycle comes from the audit trail: current member
    // rows alone lose everyone who was removed (their row is deleted).
    // Current rows remain a fallback for initial members, who have no
    // member_add audit row; skip the fallback when the latest audit
    // event for that agent is the add that produced the current row.
    const auditTruncated = membershipAuditRows.length > MAX_ROWS;
    const lifecycle = membershipAuditRows.slice(0, MAX_ROWS).flatMap((row) => {
      const subject = row.metadata?.[
        row.action === 'thread.member_add' ? 'addedAgentId' : 'removedAgentId'
      ];
      return typeof subject === 'string'
        ? [{ row, subject, added: row.action === 'thread.member_add' }]
        : [];
    });
    const initialJoins = new Set<string>();
    for (const { row, subject, added } of lifecycle) {
      out.push({
        eventType: added ? 'thread.member_added' : 'thread.member_removed',
        ...actor(subject), threadId, objectId: row.id,
        occurredAt: row.createdAt.toISOString(),
      });
      // An initial member who was removed has no member_add row; their
      // membership began with the thread, so record that join instead
      // of showing a removal with no preceding history.
      if (!added && !auditTruncated && !initialJoins.has(subject)
        && !lifecycle.some((e) => e.subject === subject && e.added
          && e.row.createdAt <= row.createdAt)) {
        initialJoins.add(subject);
        out.push({
          eventType: 'thread.member_added', ...actor(subject),
          threadId, objectId: row.id,
          occurredAt: thread.createdAt.toISOString(),
        });
      }
    }
    for (const m of members) {
      const latest = lifecycle
        .filter((e) => e.subject === m.agentId)
        .sort((a, b) => b.row.createdAt.getTime() - a.row.createdAt.getTime())[0];
      if (latest?.added && latest.row.createdAt >= m.joinedAt) continue;
      out.push({
        eventType: 'thread.member_added',
        ...(m.principalKind === 'human' && m.humanUserId
          ? { actorId: m.humanUserId, actorName: m.humanDisplayName ?? m.humanUserId }
          : actor(m.agentId)),
        threadId, objectId: m.id, occurredAt: m.joinedAt.toISOString(),
      });
    }
    for (const m of messages) {
      out.push({
        eventType: 'message.queued',
        ...(m.senderPrincipalKind === 'human' && m.senderHumanUserId
          ? { actorId: m.senderHumanUserId, actorName: m.senderDisplayName ?? m.senderHumanUserId }
          : actor(m.senderAgentId)),
        threadId, objectId: m.id, occurredAt: m.createdAt.toISOString(),
      });
    }
    for (const q of queue) {
      if (q.claimedAt) out.push({
        eventType: 'message.claimed', ...actor(q.claimedBy ?? q.recipientAgentId),
        threadId, objectId: q.messageId, occurredAt: q.claimedAt.toISOString(),
      });
      if (q.ackedAt) out.push({
        eventType: 'message.acked', ...actor(q.recipientAgentId),
        threadId, objectId: q.messageId, occurredAt: q.ackedAt.toISOString(),
      });
      if (q.status === QueueEntryStatus.DeadLetter) out.push({
        eventType: 'message.dead_letter', ...actor(q.recipientAgentId),
        threadId, objectId: q.messageId, occurredAt: q.updatedAt.toISOString(),
      });
    }
    for (const d of dispositionRows) {
      out.push({
        eventType: d.disposition === 'quarantined'
          ? 'message.quarantined'
          : 'message.rejected',
        ...actor(d.recipientAgentId),
        threadId, objectId: d.messageId,
        occurredAt: d.createdAt.toISOString(),
      });
    }
    for (const e of grantEvents) {
      out.push(e.actorName ? e : { ...e, actorName: name.get(e.actorId) ?? e.actorId });
    }
    // Deterministic order: newest first, then event type and
    // source object id, so page boundaries never duplicate or
    // skip rows that share a timestamp.
    const sorted = out.sort((a, b) =>
      b.occurredAt.localeCompare(a.occurredAt)
      || a.eventType.localeCompare(b.eventType)
      || (a.objectId ?? '').localeCompare(b.objectId ?? '')
      || a.actorId.localeCompare(b.actorId));
    return { data: sorted.slice(offset, offset + limit), total: sorted.length, limit, offset };
  }
}
