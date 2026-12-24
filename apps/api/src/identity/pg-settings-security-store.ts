/**
 * PostgreSQL Settings S3 store. One transaction per operation:
 * actor membership re-read under lock (role matrix or stable
 * 403), tenant-scoped rows, audit row written first in the same
 * transaction (ES-16) with a pre-generated target id, then the
 * mutation. Allowlist writes go through the table owner's
 * transaction-scoped methods (PolicyService), so identity never
 * writes another module's table directly (ARCHITECTURE.md §4).
 * Audit reads select metadata columns only — never metadata
 * JSON, never content — newest first with a createdAt + id
 * tie-breaker so pagination is stable across equal timestamps.
 */
import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import { QueryFailedError } from 'typeorm';
import type { AuditService } from '../audit/audit.service';
import { DuplicateError, NotFoundError } from '../common/errors';
import { Agent } from '../database/entities/agent.entity';
import { AllowlistEntry } from '../database/entities/allowlist-entry.entity';
import { AuditLog } from '../database/entities/audit-log.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import type { PolicyService } from '../policy/policy.service';
import type { OrganizationRole } from './identity.types';
import type { InviteError } from './invite.types';
import {
  settingsAudit, type SettingsAuditInput,
} from './settings-agents-store';
import {
  settingsAllowlistForbidden, settingsAuditForbidden,
  type SettingsActor, type SettingsAllowlistFilter,
  type SettingsAllowlistRow, type SettingsAllowlistSenderCount,
  type SettingsAuditFilters, type SettingsAuditRow,
  type SettingsPage, type SettingsSecurityStore,
} from './settings-security-store';

export class PgSettingsSecurityStore implements SettingsSecurityStore {
  readonly kind = 'postgres' as const;

  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AuditService | null,
    private readonly policy: PolicyService,
  ) {}

  private async requireRole(
    manager: EntityManager, actor: SettingsActor,
    roles: readonly OrganizationRole[],
    forbidden: () => InviteError, write: boolean,
  ): Promise<void> {
    const member = await manager.getRepository(OrganizationMember)
      .findOne({
        where: {
          organizationId: actor.organizationId, userId: actor.userId,
        },
        lock: { mode: write ? 'pessimistic_write' : 'pessimistic_read' },
      });
    if (!member || member.status !== 'active' ||
        !roles.includes(member.role)) {
      throw forbidden();
    }
  }

  assertRole(
    actor: SettingsActor, roles: readonly OrganizationRole[],
    forbidden: () => InviteError,
  ): Promise<void> {
    return this.dataSource.transaction((manager) =>
      this.requireRole(manager, actor, roles, forbidden, false));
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

  private async senderCount(
    manager: EntityManager, tenantId: string, senderAgentId: string,
  ): Promise<number> {
    return manager.getRepository(AllowlistEntry).count({
      where: { tenantId, senderAgentId },
    });
  }

  /**
   * Exact per-sender counts for the whole tenant in ONE grouped
   * query — the page rows and the `senderCounts` aggregate both
   * read from it, so listing never issues a count query per row.
   */
  private async senderCounts(
    manager: EntityManager, tenantId: string,
  ): Promise<SettingsAllowlistSenderCount[]> {
    const rows = await manager.query(
      `SELECT sender_agent_id AS "senderAgentId",
              COUNT(*)::int AS "senderEntryCount"
         FROM allowlist_entries
        WHERE tenant_id = $1
        GROUP BY sender_agent_id
        ORDER BY sender_agent_id`,
      [tenantId],
    ) as SettingsAllowlistSenderCount[];
    return rows.map((row) => ({
      senderAgentId: row.senderAgentId,
      senderEntryCount: Number(row.senderEntryCount),
    }));
  }

  private toRow(
    entry: AllowlistEntry, handles: Map<string, string>,
    senderEntryCount: number,
  ): SettingsAllowlistRow {
    return {
      id: entry.id, tenantId: entry.tenantId,
      senderAgentId: entry.senderAgentId,
      senderHandle: handles.get(entry.senderAgentId) ?? '',
      recipientAgentId: entry.recipientAgentId,
      recipientHandle: handles.get(entry.recipientAgentId) ?? '',
      senderEntryCount,
      createdAt: entry.createdAt,
    };
  }

  private async handles(
    manager: EntityManager, tenantId: string, agentIds: string[],
  ): Promise<Map<string, string>> {
    const ids = [...new Set(agentIds)];
    if (ids.length === 0) return new Map();
    const agents = await manager.getRepository(Agent)
      .createQueryBuilder('agent')
      .where('agent.tenant_id = :tenantId', { tenantId })
      .andWhere('agent.id IN (:...ids)', { ids })
      .getMany();
    return new Map(agents.map((a) => [a.id, a.handle]));
  }

  async listAllowlist(
    actor: SettingsActor, filter: SettingsAllowlistFilter,
    page: SettingsPage,
  ) {
    return this.dataSource.transaction(async (manager) => {
      await this.requireRole(
        manager, actor, ['owner'], settingsAllowlistForbidden, false);
      const [entries, total] = await manager
        .getRepository(AllowlistEntry).findAndCount({
          where: {
            tenantId: actor.organizationId,
            ...(filter.senderAgentId
              ? { senderAgentId: filter.senderAgentId } : {}),
            ...(filter.recipientAgentId
              ? { recipientAgentId: filter.recipientAgentId } : {}),
          },
          order: { createdAt: 'ASC', id: 'ASC' },
          take: page.limit, skip: page.offset,
        });
      const handles = await this.handles(
        manager, actor.organizationId,
        entries.flatMap((e) => [e.senderAgentId, e.recipientAgentId]));
      const senderCounts = await this.senderCounts(
        manager, actor.organizationId);
      const countBySender = new Map(senderCounts.map(
        (c) => [c.senderAgentId, c.senderEntryCount]));
      const rows = entries.map((entry) => this.toRow(
        entry, handles, countBySender.get(entry.senderAgentId) ?? 0));
      return { rows, total, senderCounts };
    });
  }

  async addAllowlist(
    actor: SettingsActor, senderAgentId: string,
    recipientAgentId: string,
  ) {
    try {
      return await this.dataSource.transaction(async (manager) => {
        await this.requireRole(
          manager, actor, ['owner'], settingsAllowlistForbidden, true);
        const agents = manager.getRepository(Agent);
        const sender = await agents.findOne({
          where: { id: senderAgentId, tenantId: actor.organizationId },
          lock: { mode: 'pessimistic_read' },
        });
        if (!sender) {
          throw new NotFoundError('Sender agent not found', {
            agentId: senderAgentId,
          });
        }
        const recipient = await agents.findOne({
          where: {
            id: recipientAgentId, tenantId: actor.organizationId,
          },
          lock: { mode: 'pessimistic_read' },
        });
        if (!recipient) {
          throw new NotFoundError('Recipient agent not found', {
            agentId: recipientAgentId,
          });
        }
        const existing = await manager.getRepository(AllowlistEntry)
          .findOne({
            where: {
              tenantId: actor.organizationId,
              senderAgentId, recipientAgentId,
            },
          });
        if (existing) {
          throw new DuplicateError('Allowlist entry already exists', {
            senderAgentId, recipientAgentId,
          });
        }
        const id = randomUUID();
        await this.auditTx(manager, settingsAudit(
          actor, 'allowlist.add', 'allowlist', id, {
            senderAgentId, senderHandle: sender.handle,
            recipientAgentId, recipientHandle: recipient.handle,
          }));
        const saved = await this.policy.insertAllowlistTx(manager, {
          id, tenantId: actor.organizationId,
          senderAgentId, recipientAgentId,
        });
        return this.toRow(saved, new Map([
          [sender.id, sender.handle], [recipient.id, recipient.handle],
        ]), await this.senderCount(
          manager, actor.organizationId, senderAgentId));
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new DuplicateError('Allowlist entry already exists', {
          senderAgentId, recipientAgentId,
        });
      }
      throw err;
    }
  }

  async removeAllowlist(
    actor: SettingsActor, senderAgentId: string,
    recipientAgentId: string,
  ) {
    return this.dataSource.transaction(async (manager) => {
      await this.requireRole(
        manager, actor, ['owner'], settingsAllowlistForbidden, true);
      const entry = await manager.getRepository(AllowlistEntry)
        .findOne({
          where: {
            tenantId: actor.organizationId,
            senderAgentId, recipientAgentId,
          },
          lock: { mode: 'pessimistic_write' },
        });
      if (!entry) {
        return {
          removed: false,
          senderEntryCount: await this.senderCount(
            manager, actor.organizationId, senderAgentId),
        };
      }
      const handles = await this.handles(
        manager, actor.organizationId, [senderAgentId, recipientAgentId]);
      await this.auditTx(manager, settingsAudit(
        actor, 'allowlist.remove', 'allowlist', entry.id, {
          senderAgentId,
          senderHandle: handles.get(senderAgentId) ?? null,
          recipientAgentId,
          recipientHandle: handles.get(recipientAgentId) ?? null,
        }));
      await this.policy.deleteAllowlistTx(manager, entry);
      return {
        removed: true,
        senderEntryCount: await this.senderCount(
          manager, actor.organizationId, senderAgentId),
      };
    });
  }

  async listAudit(
    actor: SettingsActor, filters: SettingsAuditFilters,
    page: SettingsPage,
  ) {
    return this.dataSource.transaction(async (manager) => {
      await this.requireRole(
        manager, actor, ['owner', 'admin'],
        settingsAuditForbidden, false);
      const qb = manager.getRepository(AuditLog)
        .createQueryBuilder('audit')
        .select([
          'audit.id', 'audit.tenantId', 'audit.actor', 'audit.action',
          'audit.targetType', 'audit.targetId', 'audit.createdAt',
        ])
        .where('audit.tenant_id = :tenantId', {
          tenantId: actor.organizationId,
        });
      if (filters.actor !== undefined) {
        qb.andWhere('audit.actor = :actor', { actor: filters.actor });
      }
      if (filters.action !== undefined) {
        qb.andWhere('audit.action = :action', { action: filters.action });
      }
      if (filters.targetType !== undefined) {
        qb.andWhere('audit.target_type = :targetType', {
          targetType: filters.targetType,
        });
      }
      if (filters.targetId !== undefined) {
        qb.andWhere('audit.target_id = :targetId', {
          targetId: filters.targetId,
        });
      }
      if (filters.from !== undefined) {
        qb.andWhere('audit.created_at >= :from', { from: filters.from });
      }
      if (filters.to !== undefined) {
        // Half-open [from, to): the upper bound is exclusive (visual S3),
        // so a row exactly at `to` belongs to the next local day.
        qb.andWhere('audit.created_at < :to', { to: filters.to });
      }
      const [rows, total] = await qb
        .orderBy('audit.created_at', 'DESC')
        .addOrderBy('audit.id', 'DESC')
        .take(page.limit).skip(page.offset)
        .getManyAndCount();
      return {
        rows: rows.map((row): SettingsAuditRow => ({
          id: row.id, tenantId: row.tenantId, actor: row.actor,
          action: row.action, targetType: row.targetType,
          targetId: row.targetId, createdAt: row.createdAt,
        })),
        total,
      };
    });
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof QueryFailedError &&
    (err as { driverError?: { code?: string } }).driverError?.code === '23505'
  );
}
