/**
 * PostgreSQL Settings S2 store. One transaction per operation:
 * actor membership re-read under lock (Owner + active or 403),
 * tenant-scoped rows, audit row written first in the same
 * transaction (ES-16) with a pre-generated target id, then the
 * mutation. Agent/token writes go through the table owners'
 * transaction-scoped methods (AgentsService/TokensService), so
 * identity never writes another module's table directly
 * (ARCHITECTURE.md §4). Rotate/revoke lock the token row, so
 * concurrent rotates serialize and exactly one wins; the loser
 * re-reads a revoked token and gets 409.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { QueryFailedError } from 'typeorm';
import type { AgentsService } from '../agents/agents.service';
import type { AuditService } from '../audit/audit.service';
import type { TokensService } from '../auth/tokens.service';
import { DuplicateError } from '../common/errors';
import { Agent, AgentStatus } from '../database/entities/agent.entity';
import {
  AgentToken, TokenScope,
} from '../database/entities/agent-token.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import {
  settingsAdminTokenRotateForbidden, settingsAgentsForbidden,
  settingsAudit,
  type SettingsAgentActor, type SettingsAgentRow,
  type SettingsAgentStatus, type SettingsAgentsStore,
  type SettingsAuditInput, type SettingsPage, type SettingsTokenRow,
} from './settings-agents-store';

function toAgentRow(agent: Agent, activeTokenCount = 0): SettingsAgentRow {
  return {
    id: agent.id, tenantId: agent.tenantId, handle: agent.handle,
    displayName: agent.displayName, title: agent.title ?? null,
    status: agent.status, activeTokenCount,
    createdAt: agent.createdAt, updatedAt: agent.updatedAt,
  };
}

function toTokenRow(token: AgentToken): SettingsTokenRow {
  return {
    id: token.id, tenantId: token.tenantId, agentId: token.agentId,
    tokenPrefix: token.tokenPrefix, scope: token.scope,
    revokedAt: token.revokedAt, rotatedAt: token.rotatedAt,
    expiresAt: token.expiresAt, lastUsedAt: token.lastUsedAt,
    createdAt: token.createdAt,
  };
}

export class PgSettingsAgentsStore implements SettingsAgentsStore {
  readonly kind = 'postgres' as const;

  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService | null,
    private readonly agents: AgentsService,
    private readonly tokens: TokensService,
  ) {}

  private async requireOwner(
    manager: EntityManager, actor: SettingsAgentActor, write: boolean,
  ): Promise<void> {
    const member = await manager.getRepository(OrganizationMember)
      .findOne({
        where: {
          organizationId: actor.organizationId, userId: actor.userId,
        },
        lock: { mode: write ? 'pessimistic_write' : 'pessimistic_read' },
      });
    if (!member || member.status !== 'active' || member.role !== 'owner') {
      throw settingsAgentsForbidden();
    }
  }

  private async auditTx(
    manager: EntityManager, input: SettingsAuditInput,
  ): Promise<void> {
    if (this.audit) { await this.audit.record(input, manager); return; }
    await manager.query(
      `INSERT INTO audit_logs
         (tenant_id, actor, action, target_type, target_id, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [input.tenantId, input.actor, input.action, input.targetType,
        input.targetId, JSON.stringify(input.metadata)],
    );
  }

  /** One grouped count for the whole page (never per-agent):
   *  codes not revoked and not expired, either scope. */
  private async activeTokenCounts(
    manager: EntityManager, tenantId: string, agentIds: string[],
  ): Promise<Map<string, number>> {
    if (agentIds.length === 0) return new Map();
    const rows = await manager.getRepository(AgentToken)
      .createQueryBuilder('token')
      .select('token.agentId', 'agentId')
      .addSelect('COUNT(*)', 'count')
      .where('token.tenantId = :tenantId', { tenantId })
      .andWhere('token.agentId IN (:...agentIds)', { agentIds })
      .andWhere('token.revokedAt IS NULL')
      .andWhere(
        '(token.expiresAt IS NULL OR token.expiresAt > :now)',
        { now: new Date() })
      .groupBy('token.agentId')
      .getRawMany<{ agentId: string; count: string }>();
    return new Map(rows.map((row) => [row.agentId, Number(row.count)]));
  }

  async listAgents(actor: SettingsAgentActor, page: SettingsPage) {
    return this.dataSource.transaction(async (manager) => {
      await this.requireOwner(manager, actor, false);
      const [rows, total] = await manager.getRepository(Agent)
        .findAndCount({
          where: { tenantId: actor.organizationId },
          order: { createdAt: 'ASC', id: 'ASC' },
          take: page.limit, skip: page.offset,
        });
      const counts = await this.activeTokenCounts(
        manager, actor.organizationId, rows.map((row) => row.id));
      return {
        rows: rows.map((row) => toAgentRow(row, counts.get(row.id) ?? 0)),
        total,
      };
    });
  }

  async getAgent(actor: SettingsAgentActor, agentId: string) {
    return this.dataSource.transaction(async (manager) => {
      await this.requireOwner(manager, actor, false);
      const agent = await manager.getRepository(Agent).findOne({
        where: { id: agentId, tenantId: actor.organizationId },
      });
      if (!agent) return null;
      const counts = await this.activeTokenCounts(
        manager, actor.organizationId, [agent.id]);
      return toAgentRow(agent, counts.get(agent.id) ?? 0);
    });
  }

  async createAgent(
    actor: SettingsAgentActor,
    input: { handle: string; displayName: string | null; title?: string | null },
  ) {
    try {
      return await this.dataSource.transaction(async (manager) => {
        await this.requireOwner(manager, actor, true);
        const agents = manager.getRepository(Agent);
        if (await agents.findOne({ where: { handle: input.handle } })) {
          throw new DuplicateError(
            `Agent handle already exists: ${input.handle}`,
            { field: 'handle' },
          );
        }
        const id = randomUUID();
        await this.auditTx(manager, settingsAudit(
          actor, 'agent.create', 'agent', id, { handle: input.handle }));
        const saved = await this.agents.insertAgentTx(manager, {
          id, handle: input.handle, displayName: input.displayName,
          title: input.title ?? null,
          tenantId: actor.organizationId,
        });
        return toAgentRow(saved);
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new DuplicateError(
          `Agent handle already exists: ${input.handle}`,
          { field: 'handle' },
        );
      }
      throw err;
    }
  }

  async setAgentStatus(
    actor: SettingsAgentActor, agentId: string,
    status: SettingsAgentStatus,
  ) {
    return this.dataSource.transaction(async (manager) => {
      await this.requireOwner(manager, actor, true);
      const agents = manager.getRepository(Agent);
      const agent = await agents.findOne({
        where: { id: agentId, tenantId: actor.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!agent) return null;
      const counts = await this.activeTokenCounts(
        manager, actor.organizationId, [agent.id]);
      const count = counts.get(agent.id) ?? 0;
      if (agent.status === status) return toAgentRow(agent, count);
      await this.auditTx(manager, settingsAudit(
        actor,
        status === 'suspended' ? 'agent.suspend' : 'agent.update',
        'agent', agent.id, { handle: agent.handle, status }));
      return toAgentRow(await this.agents.updateAgentStatusTx(
        manager, agent, status as AgentStatus), count);
    });
  }

  async listTokens(
    actor: SettingsAgentActor, agentId: string, page: SettingsPage,
  ) {
    return this.dataSource.transaction(async (manager) => {
      await this.requireOwner(manager, actor, false);
      const agent = await manager.getRepository(Agent).findOne({
        where: { id: agentId, tenantId: actor.organizationId },
      });
      if (!agent) return null;
      const [rows, total] = await manager.getRepository(AgentToken)
        .findAndCount({
          where: { agentId: agent.id, tenantId: actor.organizationId },
          order: { createdAt: 'DESC', id: 'DESC' },
          take: page.limit, skip: page.offset,
        });
      return { rows: rows.map(toTokenRow), total };
    });
  }

  async issueToken(
    actor: SettingsAgentActor, agentId: string,
    input: { tokenHash: string; tokenPrefix: string },
  ) {
    return this.dataSource.transaction(async (manager) => {
      await this.requireOwner(manager, actor, true);
      const agent = await manager.getRepository(Agent).findOne({
        where: { id: agentId, tenantId: actor.organizationId },
        lock: { mode: 'pessimistic_read' },
      });
      if (!agent) return null;
      const id = randomUUID();
      await this.auditTx(manager, settingsAudit(
        actor, 'token.issue', 'token', id,
        { agentId: agent.id, agentHandle: agent.handle, scope: 'messaging' }));
      const saved = await this.tokens.insertTokenTx(manager, {
        id, tenantId: actor.organizationId, agentId: agent.id,
        tokenHash: input.tokenHash, tokenPrefix: input.tokenPrefix,
        scope: TokenScope.Messaging, expiresAt: null,
      });
      return toTokenRow(saved);
    });
  }

  async rotateToken(
    actor: SettingsAgentActor, tokenId: string,
    input: { tokenHash: string; tokenPrefix: string },
  ) {
    return this.dataSource.transaction(async (manager) => {
      await this.requireOwner(manager, actor, true);
      const tokens = manager.getRepository(AgentToken);
      const old = await tokens.findOne({
        where: { id: tokenId, tenantId: actor.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!old) return null;
      // Settings must not issue admin scope, including via rotate:
      // reject before audit/mutation (legacy /admin path rotates).
      if (old.scope === TokenScope.Admin) {
        throw settingsAdminTokenRotateForbidden();
      }
      if (old.revokedAt !== null) {
        throw new DuplicateError('Token already revoked', { tokenId });
      }
      const agent = await manager.getRepository(Agent).findOne({
        where: { id: old.agentId, tenantId: actor.organizationId },
      });
      const id = randomUUID();
      await this.auditTx(manager, settingsAudit(
        actor, 'token.rotate', 'token', id, {
          rotatedId: old.id, agentId: old.agentId,
          agentHandle: agent?.handle ?? null, scope: TokenScope.Messaging,
        }));
      const created = await this.tokens.insertTokenTx(manager, {
        id, tenantId: old.tenantId, agentId: old.agentId,
        tokenHash: input.tokenHash, tokenPrefix: input.tokenPrefix,
        scope: TokenScope.Messaging, expiresAt: old.expiresAt,
      });
      await this.tokens.markTokenRotatedTx(manager, old.id, new Date());
      return { created: toTokenRow(created), rotatedId: old.id };
    });
  }

  async revokeToken(actor: SettingsAgentActor, tokenId: string) {
    return this.dataSource.transaction(async (manager) => {
      await this.requireOwner(manager, actor, true);
      const tokens = manager.getRepository(AgentToken);
      const token = await tokens.findOne({
        where: { id: tokenId, tenantId: actor.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!token) return null;
      if (token.revokedAt !== null) return toTokenRow(token);
      await this.auditTx(manager, settingsAudit(
        actor, 'token.revoke', 'token', token.id,
        { agentId: token.agentId, scope: token.scope }));
      return toTokenRow(await this.tokens.revokeTokenTx(
        manager, token, new Date()));
    });
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof QueryFailedError &&
    (err as { driverError?: { code?: string } }).driverError?.code === '23505'
  );
}
