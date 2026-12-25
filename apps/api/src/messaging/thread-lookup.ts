import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Thread, ThreadKind } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { Message } from '../database/entities/message.entity';
import { IAgentResolver } from '../ports/policy-audit.port';
import { ThreadDto, ThreadDtoOptions, toIso } from './messaging.types';
import { assertAgentTenant } from '../identity/identity-tenant';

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
      list.push(m.agentId);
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

  async loadThreadDto(threadId: string, options: ThreadDtoOptions = {}): Promise<ThreadDto> {
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId } });
    if (!thread) throw new NotFoundException('Thread not found');
    const members = await this.dataSource
      .getRepository(ThreadMember)
      .find({ where: { threadId } });
    const agents = await this.agents.findByIds(members.map((m) => m.agentId));
    // Latest activity = newest message (chat list order/time), not thread edit time.
    const latest = await this.dataSource.getRepository(Message)
      .createQueryBuilder('m').select('MAX(m.created_at)', 'max')
      .where('m.thread_id = :threadId', { threadId }).getRawOne<{ max: Date | string | null }>();
    const latestAt = latest?.max ? new Date(latest.max) : null;
    return {
      id: thread.id,
      kind: thread.kind,
      createdByAgentId: thread.createdByAgentId,
      members: members.map((m) => ({
        id: m.id,
        threadId: m.threadId,
        agentId: m.agentId,
        agentHandle: agents.get(m.agentId)?.handle ?? 'unknown',
        // Only participant/granted-viewer callers opt in; admin
        // metadata-only responses must not carry display names.
        ...(options.includeDisplayNames
          ? {
              agentDisplayName: agents.get(m.agentId)?.displayName ?? null,
              agentTitle: agents.get(m.agentId)?.title ?? null,
            }
          : {}),
        joinedAt: toIso(m.joinedAt),
      })),
      createdAt: toIso(thread.createdAt),
      updatedAt: toIso(latestAt && latestAt > thread.updatedAt ? latestAt : thread.updatedAt),
    };
  }

  async loadHandles(
    agentIds: string[],
  ): Promise<Map<string, string>> {
    const agents = await this.agents.findByIds(agentIds);
    return new Map(
      [...agents.entries()].map(([id, a]) => [id, a.handle] as [string, string]),
    );
  }
}
