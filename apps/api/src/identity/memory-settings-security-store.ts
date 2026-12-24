/**
 * Memory Settings S3 store (tests only). Mirrors the PostgreSQL
 * store: every operation serializes on one mutex, actor
 * membership is re-read from IdentityStoreService, audit is
 * written first, and any failure restores the pre-operation
 * snapshot — the transaction-rollback equivalent. Agents come
 * from the shared memory Settings agents registry (one agent
 * table in memory mode); audit rows written here are the ones
 * the audit list reads back.
 */
import { randomUUID } from 'node:crypto';
import { DuplicateError, NotFoundError } from '../common/errors';
import type { IdentityStoreService } from './identity-store.service';
import type { OrganizationRole } from './identity.types';
import type { InviteError } from './invite.types';
import type { MemorySettingsAgentsStore } from './memory-settings-agents-store';
import { settingsAudit } from './settings-agents-store';
import type { SettingsAuditWriter } from './memory-settings-agents-store';
import {
  settingsAllowlistForbidden, settingsAuditForbidden,
  type SettingsActor, type SettingsAllowlistFilter,
  type SettingsAllowlistRow, type SettingsAllowlistSenderCount,
  type SettingsAuditFilters, type SettingsAuditRow,
  type SettingsPage, type SettingsSecurityStore,
} from './settings-security-store';

type EntryRecord = Omit<
  SettingsAllowlistRow, 'senderHandle' | 'recipientHandle' |
  'senderEntryCount'> & { seq: number };
type AuditRecord = SettingsAuditRow & { seq: number };

export class MemorySettingsSecurityStore
implements SettingsSecurityStore {
  readonly kind = 'memory' as const;
  private entries = new Map<string, EntryRecord>();
  private audits: AuditRecord[] = [];
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly identityStore: IdentityStoreService,
    private readonly agents: MemorySettingsAgentsStore,
    private readonly auditWriter?: SettingsAuditWriter,
  ) {}

  /** Test seed/inspection helpers (memory mode only). */
  seedAudit(row: Partial<SettingsAuditRow> & {
    tenantId: string; actor: string; action: string;
  }): SettingsAuditRow {
    const record: AuditRecord = {
      id: randomUUID(), targetType: null, targetId: null,
      createdAt: new Date(), ...row, seq: ++this.seq,
    };
    this.audits.push(record);
    return stripAudit(record);
  }

  auditLog(): SettingsAuditRow[] {
    return this.audits.map(stripAudit);
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      const snapshot = {
        entries: structuredClone(this.entries),
        audits: [...this.audits],
        seq: this.seq,
      };
      try {
        return await fn();
      } catch (err) {
        this.entries = snapshot.entries;
        this.audits = snapshot.audits;
        this.seq = snapshot.seq;
        throw err;
      }
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async requireRole(
    actor: SettingsActor, roles: readonly OrganizationRole[],
    forbidden: () => InviteError,
  ): Promise<void> {
    const member = await this.identityStore.getMembership(
      actor.organizationId, actor.userId);
    if (!member || member.status !== 'active' ||
        !roles.includes(member.role)) {
      throw forbidden();
    }
  }

  assertRole(
    actor: SettingsActor, roles: readonly OrganizationRole[],
    forbidden: () => InviteError,
  ): Promise<void> {
    return this.run(() => this.requireRole(actor, roles, forbidden));
  }

  private async audit(
    actor: SettingsActor, action: string, targetId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const input = settingsAudit(
      actor, action, 'allowlist', targetId, metadata);
    if (this.auditWriter) { await this.auditWriter(input); }
    this.audits.push({
      id: randomUUID(), tenantId: input.tenantId, actor: input.actor,
      action: input.action, targetType: input.targetType,
      targetId: input.targetId, createdAt: new Date(),
      seq: ++this.seq,
    });
  }

  private senderCount(tenantId: string, senderAgentId: string): number {
    return [...this.entries.values()].filter((e) =>
      e.tenantId === tenantId && e.senderAgentId === senderAgentId).length;
  }

  private toRow(entry: EntryRecord): SettingsAllowlistRow {
    const sender = this.agents.findAgentInTenant(
      entry.tenantId, entry.senderAgentId);
    const recipient = this.agents.findAgentInTenant(
      entry.tenantId, entry.recipientAgentId);
    return {
      id: entry.id, tenantId: entry.tenantId,
      senderAgentId: entry.senderAgentId,
      senderHandle: sender?.handle ?? '',
      recipientAgentId: entry.recipientAgentId,
      recipientHandle: recipient?.handle ?? '',
      senderEntryCount: this.senderCount(
        entry.tenantId, entry.senderAgentId),
      createdAt: entry.createdAt,
    };
  }

  listAllowlist(
    actor: SettingsActor, filter: SettingsAllowlistFilter,
    page: SettingsPage,
  ) {
    return this.run(async () => {
      await this.requireRole(actor, ['owner'], settingsAllowlistForbidden);
      const tenantRows = [...this.entries.values()]
        .filter((e) => e.tenantId === actor.organizationId);
      const counts = new Map<string, number>();
      for (const entry of tenantRows) {
        counts.set(entry.senderAgentId,
          (counts.get(entry.senderAgentId) ?? 0) + 1);
      }
      const senderCounts: SettingsAllowlistSenderCount[] =
        [...counts.entries()]
          .map(([senderAgentId, senderEntryCount]) =>
            ({ senderAgentId, senderEntryCount }))
          .sort((a, b) =>
            a.senderAgentId.localeCompare(b.senderAgentId));
      const rows = tenantRows
        .filter((e) =>
          (filter.senderAgentId === undefined ||
            e.senderAgentId === filter.senderAgentId) &&
          (filter.recipientAgentId === undefined ||
            e.recipientAgentId === filter.recipientAgentId))
        .sort((a, b) => a.seq - b.seq);
      return {
        rows: rows.slice(page.offset, page.offset + page.limit)
          .map((e) => this.toRow(e)),
        total: rows.length,
        senderCounts,
      };
    });
  }

  addAllowlist(
    actor: SettingsActor, senderAgentId: string,
    recipientAgentId: string,
  ) {
    return this.run(async () => {
      await this.requireRole(actor, ['owner'], settingsAllowlistForbidden);
      const sender = this.agents.findAgentInTenant(
        actor.organizationId, senderAgentId);
      if (!sender) {
        throw new NotFoundError('Sender agent not found', {
          agentId: senderAgentId,
        });
      }
      const recipient = this.agents.findAgentInTenant(
        actor.organizationId, recipientAgentId);
      if (!recipient) {
        throw new NotFoundError('Recipient agent not found', {
          agentId: recipientAgentId,
        });
      }
      const duplicate = [...this.entries.values()].some((e) =>
        e.tenantId === actor.organizationId &&
        e.senderAgentId === senderAgentId &&
        e.recipientAgentId === recipientAgentId);
      if (duplicate) {
        throw new DuplicateError('Allowlist entry already exists', {
          senderAgentId, recipientAgentId,
        });
      }
      const id = randomUUID();
      await this.audit(actor, 'allowlist.add', id, {
        senderAgentId, senderHandle: sender.handle,
        recipientAgentId, recipientHandle: recipient.handle,
      });
      const entry: EntryRecord = {
        id, tenantId: actor.organizationId,
        senderAgentId, recipientAgentId,
        createdAt: new Date(), seq: ++this.seq,
      };
      this.entries.set(id, entry);
      return this.toRow(entry);
    });
  }

  removeAllowlist(
    actor: SettingsActor, senderAgentId: string,
    recipientAgentId: string,
  ) {
    return this.run(async () => {
      await this.requireRole(actor, ['owner'], settingsAllowlistForbidden);
      const entry = [...this.entries.values()].find((e) =>
        e.tenantId === actor.organizationId &&
        e.senderAgentId === senderAgentId &&
        e.recipientAgentId === recipientAgentId);
      if (!entry) {
        return {
          removed: false,
          senderEntryCount: this.senderCount(
            actor.organizationId, senderAgentId),
        };
      }
      const sender = this.agents.findAgentInTenant(
        actor.organizationId, senderAgentId);
      const recipient = this.agents.findAgentInTenant(
        actor.organizationId, recipientAgentId);
      await this.audit(actor, 'allowlist.remove', entry.id, {
        senderAgentId, senderHandle: sender?.handle ?? null,
        recipientAgentId, recipientHandle: recipient?.handle ?? null,
      });
      this.entries.delete(entry.id);
      return {
        removed: true,
        senderEntryCount: this.senderCount(
          actor.organizationId, senderAgentId),
      };
    });
  }

  listAudit(
    actor: SettingsActor, filters: SettingsAuditFilters,
    page: SettingsPage,
  ) {
    return this.run(async () => {
      await this.requireRole(
        actor, ['owner', 'admin'], settingsAuditForbidden);
      const rows = this.audits
        .filter((r) => r.tenantId === actor.organizationId &&
          (filters.actor === undefined || r.actor === filters.actor) &&
          (filters.action === undefined || r.action === filters.action) &&
          (filters.targetType === undefined ||
            r.targetType === filters.targetType) &&
          (filters.targetId === undefined ||
            r.targetId === filters.targetId) &&
          (filters.from === undefined || r.createdAt >= filters.from) &&
          // Half-open [from, to): upper bound exclusive (visual S3),
          // matching the PostgreSQL store at the exact boundary.
          (filters.to === undefined || r.createdAt < filters.to))
        // Newest first; seq is the insertion-order id tie-breaker
        // equivalent (ids are random UUIDs in memory mode).
        .sort((a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() || b.seq - a.seq);
      return {
        rows: rows.slice(page.offset, page.offset + page.limit)
          .map(stripAudit),
        total: rows.length,
      };
    });
  }
}

function stripAudit(row: AuditRecord): SettingsAuditRow {
  return {
    id: row.id, tenantId: row.tenantId, actor: row.actor,
    action: row.action, targetType: row.targetType,
    targetId: row.targetId, createdAt: row.createdAt,
  };
}
