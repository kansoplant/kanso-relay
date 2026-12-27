/**
 * Human thread creation (ADR-0033; new-conversation v0.1): only the
 * organization Owner creates a DM with one agent/human (reopening
 * the existing DM) or a group with selected agents/humans in the
 * same organization. Delegated admin, participant and monitor
 * roles are rejected server-side before anything is written; they
 * keep send/reply rights inside threads they already belong to.
 * Role and tenant come from the authenticated principal and are
 * re-checked against the membership row — never from client fields
 * (the DTO rejects unknown fields). Creation is the only way a
 * mixed thread starts — agents reply in-thread but never open a
 * new thread with a human.
 */
import {
  ForbiddenException, Logger, UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource, In, QueryFailedError } from 'typeorm';
import { AgentStatus } from '../database/entities/agent.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import { Thread, ThreadKind } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { canSendInThread } from '../policy/thread-send-policy';
import type { IAuditLogger, IAgentResolver } from '../ports/policy-audit.port';
import { auditMessagingBestEffort } from './messaging-audit';
import { normalizePaging, type ListQuery, type Paginated, type ThreadDto } from './messaging.types';
import { dmPrincipalPair, PrincipalKind } from './principal';
import type { ThreadLookup } from './thread-lookup';

export interface HumanCreator {
  userId: string;
  organizationId: string;
  displayName: string | null;
  role: string;
}

export interface CreateHumanThreadInput {
  kind: ThreadKind;
  memberAgentHandles?: string[];
  memberUserIds?: string[];
}

interface ResolvedMember {
  kind: PrincipalKind;
  id: string;
  displayName: string | null;
}

export class HumanThreadOperations {
  constructor(
    private readonly dataSource: DataSource,
    private readonly agents: IAgentResolver,
    private readonly audit: IAuditLogger,
    private readonly logger: Logger,
    private readonly lookup: ThreadLookup,
  ) {}

  async createThread(
    creator: HumanCreator,
    input: CreateHumanThreadInput,
  ): Promise<ThreadDto> {
    // v0.1 Owner-only creation, checked before any read/write that
    // could create a thread, membership or message. `creator` is
    // the server-side principal; a client-supplied role/tenant
    // field never reaches this layer (DTO whitelist rejects it).
    if (creator.role !== 'owner') {
      throw new ForbiddenException(
        'Only the organization Owner can create threads',
      );
    }
    if (input.kind !== ThreadKind.Direct && input.kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException('kind must be dm or group');
    }
    const handles = input.memberAgentHandles ?? [];
    const userIds = input.memberUserIds ?? [];
    if (!Array.isArray(handles) || !Array.isArray(userIds) ||
        handles.some((h) => typeof h !== 'string' || !h) ||
        userIds.some((u) => typeof u !== 'string' || !u)) {
      throw new UnprocessableEntityException('member lists must be string arrays');
    }
    if (new Set(handles).size !== handles.length ||
        new Set(userIds).size !== userIds.length) {
      throw new UnprocessableEntityException('members must not contain duplicates');
    }
    if (userIds.includes(creator.userId)) {
      throw new UnprocessableEntityException('members must not include the creator');
    }
    const total = handles.length + userIds.length;
    if (total === 0) {
      throw new UnprocessableEntityException('at least one other member is required');
    }
    if (input.kind === ThreadKind.Direct && total !== 1) {
      throw new UnprocessableEntityException('A DM must have exactly one other member');
    }
    const creatorMembership = await this.dataSource
      .getRepository(OrganizationMember)
      .findOne({
        where: { organizationId: creator.organizationId, userId: creator.userId },
      });
    // Membership row is the database truth for role/tenant: a
    // principal minted before a demotion/removal cannot create.
    if (!creatorMembership || creatorMembership.status !== 'active' ||
        creatorMembership.role !== 'owner') {
      throw new ForbiddenException(
        'Only the organization Owner can create threads',
      );
    }

    const members: ResolvedMember[] = [];
    for (const handle of handles) {
      const agent = await this.agents.findByHandle(handle);
      if (!agent || agent.tenantId !== creator.organizationId) {
        throw new UnprocessableEntityException(`Unknown agent handle: ${handle}`);
      }
      if (!canSendInThread({
        senderKind: 'human', recipientKind: 'agent', sameTenant: true,
        bothMembers: false, creating: true, senderActive: true,
        recipientActive: agent.status === undefined || agent.status === AgentStatus.Active,
      })) {
        throw new ForbiddenException('Thread policy does not permit this member');
      }
      members.push({ kind: 'agent', id: agent.id, displayName: null });
    }
    if (userIds.length > 0) {
      const rows = await this.dataSource.getRepository(OrganizationMember)
        .find({ where: { organizationId: creator.organizationId, userId: In(userIds) } });
      const byUser = new Map(rows.map((row) => [row.userId, row]));
      // Display names for selected humans (identity-owned table, read-only).
      const names = await this.humanDisplayNames(userIds);
      for (const userId of userIds) {
        const row = byUser.get(userId);
        if (!row) {
          throw new UnprocessableEntityException('Unknown member user');
        }
        if (!canSendInThread({
          senderKind: 'human', recipientKind: 'human', sameTenant: true,
          bothMembers: false, creating: true, senderActive: true,
          recipientActive: row.status === 'active' && row.role !== 'monitor',
        })) {
          throw new ForbiddenException('Thread policy does not permit this member');
        }
        members.push({ kind: 'human', id: userId, displayName: names.get(userId) ?? null });
      }
    }

    if (input.kind === ThreadKind.Direct) {
      const existing = await this.lookup.findDmByPrincipals(
        creator.organizationId,
        { kind: 'human', id: creator.userId },
        { kind: members[0].kind, id: members[0].id },
      );
      if (existing) return existing;
    }
    const [dmKeyA, dmKeyB] = input.kind === ThreadKind.Direct
      ? dmPrincipalPair(
          { kind: 'human', id: creator.userId },
          { kind: members[0].kind, id: members[0].id })
      : [null, null];
    let created: Thread;
    try {
      created = await this.dataSource.transaction(async (manager) => {
        const thread = await manager.getRepository(Thread).save(
          manager.getRepository(Thread).create({
            kind: input.kind,
            tenantId: creator.organizationId,
            createdByAgentId: null,
            createdByPrincipalKind: 'human',
            createdByHumanUserId: creator.userId,
            dmAgentAId: null,
            dmAgentBId: null,
            dmPrincipalAKey: dmKeyA,
            dmPrincipalBKey: dmKeyB,
          }),
        );
        const rows = [
          { kind: 'human' as const, id: creator.userId, displayName: creator.displayName },
          ...members,
        ].map((member) => manager.getRepository(ThreadMember).create({
          threadId: thread.id,
          tenantId: creator.organizationId,
          principalKind: member.kind,
          agentId: member.kind === 'agent' ? member.id : null,
          humanUserId: member.kind === 'human' ? member.id : null,
          humanDisplayName: member.kind === 'human' ? member.displayName : null,
        }));
        await manager.getRepository(ThreadMember).save(rows);
        return thread;
      });
    } catch (err) {
      if (input.kind === ThreadKind.Direct &&
          err instanceof QueryFailedError &&
          (err as { code?: string }).code === '23505') {
        const winner = await this.lookup.findDmByPrincipals(
          creator.organizationId,
          { kind: 'human', id: creator.userId },
          { kind: members[0].kind, id: members[0].id },
        );
        if (winner) return winner;
      }
      throw err;
    }
    await auditMessagingBestEffort(this.audit, this.logger, {
      actor: `human:${creator.userId}`,
      actorAgentId: null,
      action: 'thread.create',
      targetType: 'thread',
      targetId: created.id,
      metadata: {
        kind: input.kind,
        memberAgentCount: handles.length,
        memberHumanCount: userIds.length,
      },
      tenantId: creator.organizationId,
    });
    return this.lookup.loadThreadDto(created.id, { includeDisplayNames: true });
  }

  /** Threads the human belongs to (Messages list), latest activity first. */
  async listThreads(
    creator: HumanCreator,
    query: ListQuery & { kind?: ThreadKind },
  ): Promise<Paginated<ThreadDto>> {
    const { limit, offset } = normalizePaging(query);
    if (query.kind && query.kind !== ThreadKind.Direct && query.kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException('kind must be dm or group');
    }
    const memberships = await this.dataSource.getRepository(ThreadMember).find({
      where: { principalKind: 'human', humanUserId: creator.userId, tenantId: creator.organizationId },
    });
    const threadIds = memberships.map((m) => m.threadId);
    if (threadIds.length === 0) return { data: [], total: 0, limit, offset };
    const qb = this.dataSource.getRepository(Thread).createQueryBuilder('t')
      .where('t.id IN (:...ids)', { ids: threadIds })
      .andWhere('t.tenant_id = :tenantId', { tenantId: creator.organizationId });
    if (query.kind) qb.andWhere('t.kind = :kind', { kind: query.kind });
    const total = await qb.getCount();
    const threads = await qb
      .addSelect(
        'COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.thread_id = t.id), t.updated_at)',
        'latest_activity')
      .orderBy('latest_activity', 'DESC')
      .addOrderBy('t.id', 'DESC')
      .skip(offset)
      .take(limit)
      .getMany();
    const data: ThreadDto[] = [];
    for (const thread of threads) {
      data.push(await this.lookup.loadThreadDto(thread.id, { includeDisplayNames: true }));
    }
    return { data, total, limit, offset };
  }

  private async humanDisplayNames(userIds: string[]): Promise<Map<string, string>> {
    try {
      const rows = await this.dataSource.query(
        'SELECT "id", "name" FROM "user" WHERE "id" = ANY($1::text[])',
        [userIds],
      ) as { id: string; name: string }[];
      return new Map(rows.map((row) => [row.id, row.name]));
    } catch {
      // Display name is presentation only; membership already validated.
      return new Map();
    }
  }
}
