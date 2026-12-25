/**
 * AgentsService — agent CRUD for the admin endpoints (rest.md §5.3).
 *
 * - `handle` is a unique lowercase slug; a duplicate is a 409
 *   DUPLICATE_REQUEST (checked up front, and the DB unique constraint
 *   is the backstop against races).
 * - `status: suspended` locks authentication immediately: `AuthService`
 *   checks `agents.status` on every token verification, so no token
 *   cache or grace period exists.
 * - There is NO agent delete endpoint in MVP (rest.md §5.3): suspend +
 *   token revocation is the removal path. Hard delete needs a separate
 *   ADR/Owner decision.
 * - Every mutation writes a metadata-only audit row: `agent.create`,
 *   `agent.update`, `agent.suspend`.
 */
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository, type EntityManager } from 'typeorm';
import { Agent, AgentStatus } from '../database/entities/agent.entity';
import { AuditService } from '../audit/audit.service';
import {
  DuplicateError,
  NotFoundError,
  ValidationError,
} from '../common/errors';
import { HANDLE_PATTERN } from '@kanso-relay/shared';
import {
  normalizePagination,
  paginate,
  type PaginatedResult,
} from '../common/pagination';

export interface AgentDto {
  id: string;
  handle: string;
  displayName: string | null;
  title: string | null;
  status: AgentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAgentInput {
  tenantId: string;
  handle: string;
  displayName?: string;
  title?: string | null;
  /** Acting admin (handle) for the audit row. */
  actor: string;
  actorAgentId?: string | null;
}

export interface UpdateAgentInput {
  tenantId: string;
  displayName?: string;
  title?: string | null;
  status?: AgentStatus;
  /** Acting admin (handle) for the audit row. */
  actor: string;
  actorAgentId?: string | null;
}

export interface ListAgentsFilters {
  tenantId?: string;
  status?: string;
  limit?: unknown;
  offset?: unknown;
}

export function toAgentDto(agent: Agent): AgentDto {
  return {
    id: agent.id,
    handle: agent.handle,
    displayName: agent.displayName,
    title: agent.title ?? null,
    status: agent.status,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
  };
}

@Injectable()
export class AgentsService {
  constructor(
    @InjectRepository(Agent)
    private readonly agents: Repository<Agent>,
    private readonly audit: AuditService,
  ) {}

  async createAgent(input: CreateAgentInput): Promise<AgentDto> {
    validateHandle(input.handle);
    if (input.displayName !== undefined && input.displayName.length > 128) {
      throw new ValidationError('Invalid displayName: max 128 characters', {
        field: 'displayName',
      });
    }
    normalizeTitle(input.title);
    const existing = await this.agents.findOne({ where: { handle: input.handle } });
    if (existing) {
      throw new DuplicateError(`Agent handle already exists: ${input.handle}`, {
        field: 'handle',
      });
    }
    const row = this.agents.create({
      handle: input.handle,
      displayName: input.displayName ?? null,
      title: normalizeTitle(input.title),
      status: AgentStatus.Active,
      tenantId: input.tenantId,
    });
    let saved: Agent;
    try {
      saved = await this.agents.save(row);
    } catch (err) {
      // Race backstop: the DB unique constraint on `handle`.
      if (isUniqueViolation(err)) {
        throw new DuplicateError(`Agent handle already exists: ${input.handle}`, {
          field: 'handle',
        });
      }
      throw err;
    }
    await this.audit.record({
      actor: input.actor,
      actorAgentId: input.actorAgentId ?? null,
      action: 'agent.create',
      targetType: 'agent',
      targetId: saved.id,
      metadata: { handle: saved.handle },
      tenantId: saved.tenantId,
    });
    return toAgentDto(saved);
  }

  async listAgents(
    filters: ListAgentsFilters,
  ): Promise<PaginatedResult<AgentDto>> {
    const { limit, offset } = normalizePagination(filters);
    if (
      filters.status !== undefined &&
      filters.status !== AgentStatus.Active &&
      filters.status !== AgentStatus.Suspended
    ) {
      throw new ValidationError('Invalid status: must be active or suspended', {
        field: 'status',
      });
    }
    const [rows, total] = await this.agents.findAndCount({
      where: { ...(filters.status !== undefined ? { status: filters.status as AgentStatus } : {}), ...(filters.tenantId ? { tenantId: filters.tenantId } : {}) },
      order: { createdAt: 'ASC' },
      take: limit,
      skip: offset,
    });
    return paginate(rows.map(toAgentDto), total, { limit, offset });
  }

  async getAgent(id: string, tenantId: string): Promise<AgentDto> {
    return toAgentDto(await this.findAgentOrThrow(id, tenantId));
  }

  /**
   * Entity lookups for cross-module consumers (MessagingService,
   * QueueService via the `AGENT_RESOLVER` port). These return the
   * entity (or null) instead of throwing, so callers can map a
   * missing agent to their own 404 semantics.
   */
  async findByHandle(handle: string): Promise<Agent | null> {
    return this.agents.findOne({ where: { handle } });
  }

  async findById(id: string): Promise<Agent | null> {
    return this.agents.findOne({ where: { id } });
  }

  async findByIds(ids: string[]): Promise<Map<string, Agent>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const agents = await this.agents
      .createQueryBuilder('a')
      .where('a.id IN (:...ids)', { ids: unique })
      .getMany();
    return new Map(agents.map((a) => [a.id, a]));
  }

  async updateAgent(id: string, input: UpdateAgentInput): Promise<AgentDto> {
    const agent = await this.findAgentOrThrow(id, input.tenantId);
    if (input.status !== undefined && input.status !== AgentStatus.Active && input.status !== AgentStatus.Suspended) {
      throw new ValidationError('Invalid status: must be active or suspended', {
        field: 'status',
      });
    }
    if (input.displayName !== undefined && input.displayName.length > 128) {
      throw new ValidationError('Invalid displayName: max 128 characters', {
        field: 'displayName',
      });
    }
    const title = input.title === undefined
      ? undefined : normalizeTitle(input.title);

    const displayNameChanged =
      input.displayName !== undefined && input.displayName !== agent.displayName;
    const suspending =
      input.status === AgentStatus.Suspended && agent.status !== AgentStatus.Suspended;
    const reactivating =
      input.status === AgentStatus.Active && agent.status !== AgentStatus.Active;

    const titleChanged = title !== undefined && title !== (agent.title ?? null);
    if (input.displayName !== undefined) agent.displayName = input.displayName;
    if (title !== undefined) agent.title = title;
    if (input.status !== undefined) agent.status = input.status;
    const saved = await this.agents.save(agent);

    if (displayNameChanged || titleChanged || reactivating) {
      await this.audit.record({
        actor: input.actor,
        actorAgentId: input.actorAgentId ?? null,
        action: 'agent.update',
        targetType: 'agent',
        targetId: saved.id,
        metadata: { handle: saved.handle, status: saved.status },
        tenantId: saved.tenantId,
      });
    }
    if (suspending) {
      // Suspend locks authentication immediately (AuthService re-checks
      // status on every verification); it gets its own audit action.
      await this.audit.record({
        actor: input.actor,
        actorAgentId: input.actorAgentId ?? null,
        action: 'agent.suspend',
        targetType: 'agent',
        targetId: saved.id,
        metadata: { handle: saved.handle },
      tenantId: saved.tenantId,
      });
    }
    return toAgentDto(saved);
  }

  /**
   * Transaction-scoped writes for Settings S2 (identity module):
   * the caller owns the transaction, the actor-membership lock
   * and the audit-first row; the write itself stays with the
   * table owner (ARCHITECTURE.md §4, no cross-module writes).
   */
  async insertAgentTx(
    manager: EntityManager,
    input: {
      id: string; tenantId: string; handle: string;
      displayName: string | null; title?: string | null;
    },
  ): Promise<Agent> {
    const agents = manager.getRepository(Agent);
    return agents.save(agents.create({
      id: input.id, tenantId: input.tenantId, handle: input.handle,
      displayName: input.displayName, title: input.title ?? null,
      status: AgentStatus.Active,
    }));
  }

  async updateAgentStatusTx(
    manager: EntityManager, agent: Agent, status: AgentStatus,
  ): Promise<Agent> {
    agent.status = status;
    return manager.getRepository(Agent).save(agent);
  }

  private async findAgentOrThrow(id: string, tenantId: string): Promise<Agent> {
    const agent = await this.agents.findOne({ where: { id, tenantId } });
    if (!agent) {
      throw new NotFoundError('Agent not found', { agentId: id });
    }
    return agent;
  }
}

/** Trim a job title; blank/absent becomes null, >128 is a 422. */
export function normalizeTitle(
  title: string | null | undefined,
): string | null {
  if (title === undefined || title === null) return null;
  if (typeof title !== 'string' || title.trim().length > 128) {
    throw new ValidationError('Invalid title: max 128 characters', {
      field: 'title',
    });
  }
  const trimmed = title.trim();
  return trimmed === '' ? null : trimmed;
}

function validateHandle(handle: unknown): void {
  if (typeof handle !== 'string' || !HANDLE_PATTERN.test(handle)) {
    throw new ValidationError(
      'Invalid handle: lowercase slug (letters, digits, - or _), max 64 characters',
      { field: 'handle' },
    );
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof QueryFailedError &&
    typeof (err as { driverError?: { code?: string } }).driverError?.code === 'string' &&
    (err as { driverError: { code: string } }).driverError.code === '23505'
  );
}
