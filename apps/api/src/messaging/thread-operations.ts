import {
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';
import { Thread } from '../database/entities/thread.entity';
import { ThreadKind } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import {
  IAuditLogger,
  IAgentResolver,
  IPolicyChecker,
} from '../ports/policy-audit.port';
import { auditMessagingBestEffort } from './messaging-audit';
import {
  ListQuery,
  Paginated,
  ThreadDto,
  ThreadDtoOptions,
  ThreadMemberDto,
  normalizePaging,
  toIso,
} from './messaging.types';
import { assertAgentTenant } from '../identity/identity-tenant';
import { ThreadLookup } from './thread-lookup';
import { dmPrincipalPair } from './principal';

/** Thread creation, listing and membership operations. */
export class ThreadOperations {
  constructor(
    private readonly dataSource: DataSource,
    private readonly policy: IPolicyChecker,
    private readonly agents: IAgentResolver,
    private readonly audit: IAuditLogger,
    private readonly logger: Logger,
    private readonly lookup: ThreadLookup,
  ) {}

  async createThread(
    creatorAgentId: string,
    kind: ThreadKind,
    memberHandles: string[],
  ): Promise<ThreadDto> {
    if (kind !== ThreadKind.Direct && kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException('kind must be dm or group');
    }
    if (!Array.isArray(memberHandles) || memberHandles.length === 0) {
      throw new UnprocessableEntityException(
        'memberHandles must list at least one other agent',
      );
    }
    if (new Set(memberHandles).size !== memberHandles.length) {
      throw new UnprocessableEntityException(
        'memberHandles must not contain duplicates',
      );
    }
    const creator = await this.agents.findById(creatorAgentId);
    if (!creator) {
      throw new NotFoundException('Creator agent not found');
    }
    if (memberHandles.includes(creator.handle)) {
      throw new UnprocessableEntityException(
        'memberHandles must not include the creator',
      );
    }
    if (kind === ThreadKind.Direct && memberHandles.length !== 1) {
      throw new UnprocessableEntityException(
        'A DM must have exactly one other member',
      );
    }

    const members = await this.lookup.resolveHandles(memberHandles, creator.tenantId);
    for (const member of members) {
      if (!(await this.policy.canMessage(creatorAgentId, member.id))) {
        throw new ForbiddenException(
          'Allowlist does not permit messaging this agent',
        );
      }
    }

    if (kind === ThreadKind.Direct) {
      const existing = await this.lookup.findDmThread(creatorAgentId, members[0].id);
      if (existing) return existing;
    }

    // Canonical DM pair (sorted member ids) for the DB unique
    // invariant `UQ_threads_dm_pair`; NULL for group threads.
    // JS lexicographic order on canonical lowercase UUIDs matches
    // Postgres uuid ordering (the migration's array_agg ORDER BY).
    const dmPair: [string | null, string | null] =
      kind === ThreadKind.Direct
        ? ([creatorAgentId, members[0].id].sort() as [string, string])
        : [null, null];
    const [dmAgentAId, dmAgentBId] = dmPair;
    const [dmPrincipalAKey, dmPrincipalBKey] = kind === ThreadKind.Direct
      ? dmPrincipalPair(
          { kind: 'agent', id: creatorAgentId },
          { kind: 'agent', id: members[0].id })
      : [null, null];

    let created: Thread;
    try {
      created = await this.dataSource.transaction(async (manager) => {
        const thread = await manager.getRepository(Thread).save(
          manager.getRepository(Thread).create({
            kind,
            createdByAgentId: creatorAgentId,
            createdByPrincipalKind: 'agent',
            createdByHumanUserId: null,
            dmAgentAId,
            dmAgentBId,
            dmPrincipalAKey,
            dmPrincipalBKey,
            tenantId: creator.tenantId,
          }),
        );
        const memberRows = [creator, ...members].map((a) =>
          manager.getRepository(ThreadMember).create({
            threadId: thread.id,
            tenantId: creator.tenantId,
            principalKind: 'agent' as const,
            agentId: a.id,
            humanUserId: null,
            humanDisplayName: null,
          }),
        );
        await manager.getRepository(ThreadMember).save(memberRows);
        return thread;
      });
    } catch (err) {
      // Race: a concurrent create for the same DM pair won the UNIQUE
      // index — return its thread (same pattern as sendMessage).
      if (
        kind === ThreadKind.Direct &&
        err instanceof QueryFailedError &&
        (err as { code?: string }).code === '23505'
      ) {
        const winner = await this.lookup.findDmThread(
          creatorAgentId,
          members[0].id,
        );
        if (winner) return winner;
      }
      throw err;
    }
    await auditMessagingBestEffort(this.audit, this.logger, {
      actor: creator.handle,
      actorAgentId: creatorAgentId,
      action: 'thread.create',
      targetType: 'thread',
      targetId: created.id,
      metadata: { kind },
      tenantId: creator.tenantId,
    });
    return this.lookup.loadThreadDto(created.id);
  }

  async getThread(
    agentId: string,
    threadId: string,
    options: ThreadDtoOptions = {},
  ): Promise<ThreadDto> {
    await this.lookup.requireMember(agentId, threadId);
    return this.lookup.loadThreadDto(threadId, options);
  }

  /**
   * Granted-viewer thread read (M8.6 PR2) — NO membership check.
   * The caller (ViewerService) must already have verified an active
   * Monitor grant for this exact thread; never call for admin/agent
   * tokens. Display names are projected for the granted viewer.
   */
  async getGrantedThread(threadId: string): Promise<ThreadDto> {
    return this.lookup.loadThreadDto(threadId, { includeDisplayNames: true });
  }

  async listThreads(
    agentId: string,
    query: ListQuery & { kind?: ThreadKind },
    options: ThreadDtoOptions = {},
  ): Promise<Paginated<ThreadDto>> {
    const { limit, offset } = normalizePaging(query);
    if (query.kind && query.kind !== ThreadKind.Direct && query.kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException('kind must be dm or group');
    }
    const memberships = await this.dataSource
      .getRepository(ThreadMember)
      .find({ where: { agentId } });
    const threadIds = memberships.map((m) => m.threadId);
    if (threadIds.length === 0) {
      return { data: [], total: 0, limit, offset };
    }
    const qb = this.dataSource
      .getRepository(Thread)
      .createQueryBuilder('t')
      .where('t.id IN (:...ids)', { ids: threadIds })
      .andWhere('t.tenant_id = (SELECT tenant_id FROM agents WHERE id = :agentId)', { agentId });
    if (query.kind) qb.andWhere('t.kind = :kind', { kind: query.kind });
    const total = await qb.getCount();
    const threads = await qb
      .addSelect(`COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.thread_id = t.id), t.updated_at)`, 'latest_activity')
      .orderBy('latest_activity', 'DESC')
      .addOrderBy('t.id', 'DESC')
      .skip(offset)
      .take(limit)
      .getMany();
    const dtos: ThreadDto[] = [];
    for (const t of threads) dtos.push(await this.lookup.loadThreadDto(t.id, options));
    return { data: dtos, total, limit, offset };
  }

  /**
   * Admin thread list (M5, ADR-0013) — ALL threads, metadata only, no
   * membership filter. Callers are admin-scoped (AdminGuard on
   * `/admin/threads`); never call this for an agent token.
   */
  async listAllThreads(
    query: ListQuery & { kind?: ThreadKind; tenantId: string },
  ): Promise<Paginated<ThreadDto>> {
    const { limit, offset } = normalizePaging(query);
    if (query.kind && query.kind !== ThreadKind.Direct && query.kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException('kind must be dm or group');
    }
    const qb = this.dataSource
      .getRepository(Thread)
      .createQueryBuilder('t')
      .where('t.tenant_id = :tenantId', { tenantId: query.tenantId });
    if (query.kind) qb.andWhere('t.kind = :kind', { kind: query.kind });
    const total = await qb.getCount();
    const threads = await qb
      .addSelect(`COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.thread_id = t.id), t.updated_at)`, 'latest_activity')
      .orderBy('latest_activity', 'DESC')
      .addOrderBy('t.id', 'DESC')
      .skip(offset)
      .take(limit)
      .getMany();
    const dtos: ThreadDto[] = [];
    for (const t of threads) dtos.push(await this.lookup.loadThreadDto(t.id));
    return { data: dtos, total, limit, offset };
  }

  /**
   * Admin single-thread metadata (M5, ADR-0013) — no membership check.
   * 404 only when the thread does not exist.
   */
  async getThreadAsAdmin(threadId: string, tenantId: string): Promise<ThreadDto> {
    const thread = await this.dataSource.getRepository(Thread)
      .findOne({ where: { id: threadId, tenantId } });
    if (!thread) throw new NotFoundException('Thread not found');
    return this.lookup.loadThreadDto(threadId);
  }

  async addMember(
    agentId: string,
    threadId: string,
    agentHandle: string,
  ): Promise<ThreadMemberDto> {
    const thread = await this.lookup.requireMember(agentId, threadId);
    if (thread.kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException(
        'Cannot add members to a DM thread',
      );
    }
    await this.assertAgentOnlyThread(threadId);
    const agent = await this.agents.findByHandle(agentHandle);
    if (!agent) {
      throw new UnprocessableEntityException(
        `Unknown agent handle: ${agentHandle}`,
      );
    }
    try { assertAgentTenant(agent.tenantId, thread.tenantId); } catch { throw new UnprocessableEntityException(`Unknown agent handle: ${agentHandle}`); }
    if (!(await this.policy.canMessage(agentId, agent.id))) {
      throw new ForbiddenException(
        'Allowlist does not permit messaging this agent',
      );
    }
    const existing = await this.dataSource
      .getRepository(ThreadMember)
      .findOne({ where: { threadId, agentId: agent.id } });
    if (existing) {
      throw new ConflictException('Agent is already a member of this thread');
    }
    const row = await this.dataSource
      .getRepository(ThreadMember)
      .save(
        this.dataSource.getRepository(ThreadMember).create({
          threadId,
          tenantId: thread.tenantId,
          principalKind: 'agent' as const,
          agentId: agent.id,
          humanUserId: null,
          humanDisplayName: null,
        }),
      );
    await auditMessagingBestEffort(this.audit, this.logger, {
      actor: (await this.agents.findById(agentId))?.handle ?? 'system',
      actorAgentId: agentId,
      action: 'thread.member_add',
      targetType: 'thread',
      targetId: threadId,
      metadata: { addedAgentId: agent.id },
      tenantId: thread.tenantId,
    });
    return {
      id: row.id,
      threadId,
      principal: {
        kind: 'agent', id: agent.id, agentId: agent.id, userId: null,
        handle: agent.handle, displayName: null, title: null,
      },
      agentId: agent.id,
      agentHandle: agent.handle,
      userId: null,
      joinedAt: toIso(row.joinedAt),
    };
  }

  async removeMember(
    agentId: string,
    threadId: string,
    memberAgentId: string,
  ): Promise<{ removed: boolean }> {
    const thread = await this.lookup.requireMember(agentId, threadId);
    if (thread.kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException(
        'Cannot remove members from a DM thread',
      );
    }
    await this.assertAgentOnlyThread(threadId);
    const deleted = await this.dataSource
      .getRepository(ThreadMember)
      .delete({ threadId, agentId: memberAgentId });
    // Only an actual removal enters the membership audit trail that
    // Activity reads; an idempotent no-op must not invent history.
    if (deleted.affected) await auditMessagingBestEffort(this.audit, this.logger, {
      actor: (await this.agents.findById(agentId))?.handle ?? 'system',
      actorAgentId: agentId,
      action: 'thread.member_remove',
      targetType: 'thread',
      targetId: threadId,
      metadata: { removedAgentId: memberAgentId },
      tenantId: thread.tenantId,
    });
    // Idempotent: removing someone who already left still returns 200.
    return { removed: true };
  }


  /**
   * Membership management for human-participant threads is out of
   * scope for this slice (plan §2): agents must not add/remove
   * members there; composition is fixed at human creation time.
   */
  private async assertAgentOnlyThread(threadId: string): Promise<void> {
    const members = await this.lookup.membersOf(threadId);
    if (members.some((m) => m.principalKind === 'human')) {
      throw new ForbiddenException(
        'Membership of a human-participant thread cannot be changed here');
    }
  }
}
