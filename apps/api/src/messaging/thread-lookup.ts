import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Thread, ThreadKind } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { Message } from '../database/entities/message.entity';
import { IAgentResolver } from '../ports/policy-audit.port';
import { ThreadDto, ThreadDtoOptions, toIso } from './messaging.types';
import { assertAgentTenant } from '../identity/identity-tenant';
import { agentPrincipalDto, dmPrincipalPair, humanPrincipalDto, memberPrincipalDto, PrincipalKind } from './principal';

/** Thread membership, handle resolution and DTO loading. */
export class ThreadLookup {
  constructor(
    private readonly dataSource: DataSource,
    private readonly agents: IAgentResolver,
  ) {}

  /** Membership check: non-members get 404 so existence is not leaked. */
  async requireMember(
    agentId: string,
    threadId: string,
  ): Promise<Thread> {
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId } });
    if (!thread) throw new NotFoundException('Thread not found');
    const agent = await this.agents.findById(agentId);
    if (!agent) throw new NotFoundException('Thread not found');
    try { assertAgentTenant(thread.tenantId, agent.tenantId); } catch { throw new NotFoundException('Thread not found'); }
    const member = await this.dataSource
      .getRepository(ThreadMember)
      .findOne({ where: { threadId, agentId } });
    if (!member) throw new NotFoundException('Thread not found');
    return thread;
  }

  /** Human membership check: non-members/cross-tenant get the same 404. */
  async requireHumanMember(
    userId: string,
    organizationId: string,
    threadId: string,
  ): Promise<Thread> {
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId, tenantId: organizationId } });
    if (!thread) throw new NotFoundException('Thread not found');
    const member = await this.dataSource
      .getRepository(ThreadMember)
      .findOne({ where: { threadId, principalKind: 'human', humanUserId: userId } });
    if (!member) throw new NotFoundException('Thread not found');
    return thread;
  }

  async membersOf(threadId: string): Promise<ThreadMember[]> {
    return this.dataSource.getRepository(ThreadMember).find({ where: { threadId } });
  }

  async resolveHandles(handles: string[], tenantId?: string) {
    const resolved: { id: string; handle: string }[] = [];
    for (const handle of handles) {
      const agent = await this.agents.findByHandle(handle);
      if (!agent) {
        throw new UnprocessableEntityException(
          `Unknown agent handle: ${handle}`,
        );
      }
      if (tenantId) { try { assertAgentTenant(agent.tenantId ?? tenantId, tenantId); } catch { throw new UnprocessableEntityException(`Unknown agent handle: ${handle}`); } }
      resolved.push(agent);
    }
    return resolved;
  }

  /** Find the DM thread for exactly this pair, if one exists. */
  async findDmThread(
    agentAId: string,
    agentBId: string,
  ): Promise<ThreadDto | null> {
    const memberships = await this.dataSource
      .getRepository(ThreadMember)
      .createQueryBuilder('tm')
      .where('tm.agentId IN (:...ids)', { ids: [agentAId, agentBId] })
      .getMany();
    const byThread = new Map<string, string[]>();
    for (const m of memberships) {
      const list = byThread.get(m.threadId) ?? [];
      if (m.agentId) list.push(m.agentId);
      byThread.set(m.threadId, list);
    }
    for (const [threadId, memberIds] of byThread) {
      if (
        memberIds.length === 2 &&
        memberIds.includes(agentAId) &&
        memberIds.includes(agentBId)
      ) {
        const thread = await this.dataSource
          .getRepository(Thread)
          .findOne({ where: { id: threadId, kind: ThreadKind.Direct } });
        if (thread) return this.loadThreadDto(thread.id);
      }
    }
    return null;
  }

  /** Find a DM by canonical principal pair (tenant-scoped), if one exists. */
  async findDmByPrincipals(
    tenantId: string,
    a: { kind: PrincipalKind; id: string },
    b: { kind: PrincipalKind; id: string },
  ): Promise<ThreadDto | null> {
    const [keyA, keyB] = dmPrincipalPair(a, b);
    const thread = await this.dataSource.getRepository(Thread).findOne({
      where: { tenantId, kind: ThreadKind.Direct, dmPrincipalAKey: keyA, dmPrincipalBKey: keyB },
    });
    if (thread) return this.loadThreadDto(thread.id, { includeDisplayNames: true });
    // Fallback: a DM written by a pre-principal writer has no pair keys;
    // match exact two-member composition instead of creating a duplicate.
    const rows = await this.dataSource.getRepository(ThreadMember)
      .createQueryBuilder('tm')
      .where(
        '(tm.agentId IN (:...agentIds) OR tm.humanUserId IN (:...userIds))',
        {
          agentIds: [a, b].filter((x) => x.kind === 'agent').map((x) => x.id).concat('00000000-0000-4000-8000-000000000000'),
          userIds: [a, b].filter((x) => x.kind === 'human').map((x) => x.id).concat(''),
        },
      )
      .getMany();
    const byThread = new Map<string, ThreadMember[]>();
    for (const row of rows) {
      const list = byThread.get(row.threadId) ?? [];
      list.push(row);
      byThread.set(row.threadId, list);
    }
    for (const threadId of byThread.keys()) {
      const members = await this.membersOf(threadId);
      if (members.length !== 2) continue;
      const keys = members.map((m) =>
        m.principalKind === 'human' ? `human:${m.humanUserId}` : `agent:${m.agentId}`);
      if (!keys.includes(keyA) || !keys.includes(keyB)) continue;
      const found = await this.dataSource.getRepository(Thread).findOne({
        where: { id: threadId, tenantId, kind: ThreadKind.Direct },
      });
      if (found) return this.loadThreadDto(found.id, { includeDisplayNames: true });
    }
    return null;
  }

  async loadThreadDto(threadId: string, options: ThreadDtoOptions = {}): Promise<ThreadDto> {
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId } });
    if (!thread) throw new NotFoundException('Thread not found');
    const members = await this.dataSource
      .getRepository(ThreadMember)
      .find({ where: { threadId } });
    const agentIds = members.map((m) => m.agentId).filter((id): id is string => Boolean(id));
    const agents = await this.agents.findByIds(agentIds.filter((id): id is string => Boolean(id)));
    // Latest activity = newest message (chat list order/time), not thread edit time.
    const latest = await this.dataSource.getRepository(Message)
      .createQueryBuilder('m').select('MAX(m.created_at)', 'max')
      .where('m.thread_id = :threadId', { threadId }).getRawOne<{ max: Date | string | null }>();
    const latestAt = latest?.max ? new Date(latest.max) : null;
    const strip = <T extends { displayName: string | null; title: string | null }>(dto: T): T =>
      options.includeDisplayNames ? dto : { ...dto, displayName: null, title: null };
    const creatorMember = members.find((m) =>
      thread.createdByPrincipalKind === 'human'
        ? m.principalKind === 'human' && m.humanUserId === thread.createdByHumanUserId
        : m.agentId !== null && m.agentId === thread.createdByAgentId);
    const createdBy = thread.createdByPrincipalKind === 'human' && thread.createdByHumanUserId
      ? strip(humanPrincipalDto(thread.createdByHumanUserId, creatorMember?.humanDisplayName ?? null))
      : thread.createdByAgentId
        ? strip(agentPrincipalDto({
            id: thread.createdByAgentId,
            handle: agents.get(thread.createdByAgentId)?.handle ?? 'unknown',
            displayName: agents.get(thread.createdByAgentId)?.displayName ?? null,
            title: agents.get(thread.createdByAgentId)?.title ?? null,
          }))
        : null;
    return {
      id: thread.id,
      kind: thread.kind,
      createdByAgentId: thread.createdByAgentId,
      createdBy,
      hasHumanParticipant: members.some((m) => m.principalKind === 'human'),
      members: members.map((m) => {
        const agent = m.agentId ? agents.get(m.agentId) : undefined;
        return {
          id: m.id,
          threadId: m.threadId,
          principal: strip(memberPrincipalDto(m, agent)),
          agentId: m.agentId,
          agentHandle: m.agentId ? (agent?.handle ?? 'unknown') : null,
          userId: m.humanUserId ?? null,
          // Only participant/granted-viewer callers opt in; admin
          // metadata-only responses must not carry display names.
          ...(options.includeDisplayNames
            ? {
                agentDisplayName: agent?.displayName ?? null,
                agentTitle: agent?.title ?? null,
              }
            : {}),
          joinedAt: toIso(m.joinedAt),
        };
      }),
      createdAt: toIso(thread.createdAt),
      updatedAt: toIso(latestAt && latestAt > thread.updatedAt ? latestAt : thread.updatedAt),
    };
  }

  async loadHandles(
    agentIds: (string | null)[],
  ): Promise<Map<string, string>> {
    const agents = await this.agents.findByIds(agentIds.filter((id): id is string => Boolean(id)));
    return new Map(
      [...agents.entries()].map(([id, a]) => [id, a.handle] as [string, string]),
    );
  }
}
