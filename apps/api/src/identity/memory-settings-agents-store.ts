/**
 * Memory Settings S2 store (tests only). Mirrors the PostgreSQL
 * store: every operation serializes on one mutex (the row-lock
 * equivalent, so concurrent rotates have exactly one winner),
 * actor membership is re-read from IdentityStoreService, audit
 * is written first, and any failure restores the pre-operation
 * snapshot — the transaction-rollback equivalent.
 */
import { randomUUID } from 'node:crypto';
import { DuplicateError } from '../common/errors';
import type { IdentityStoreService } from './identity-store.service';
import {
  settingsAdminTokenRotateForbidden, settingsAgentsForbidden,
  settingsAudit,
  type SettingsAgentActor, type SettingsAgentRow,
  type SettingsAgentStatus, type SettingsAgentsStore,
  type SettingsAuditInput, type SettingsPage, type SettingsTokenRow,
} from './settings-agents-store';

type AgentRecord = Omit<SettingsAgentRow, 'activeTokenCount'> & { seq: number };
type TokenRecord = SettingsTokenRow & { seq: number; tokenHash: string };

export type SettingsAuditWriter = (
  input: SettingsAuditInput,
) => void | Promise<void>;

export class MemorySettingsAgentsStore implements SettingsAgentsStore {
  readonly kind = 'memory' as const;
  private agents = new Map<string, AgentRecord>();
  private tokens = new Map<string, TokenRecord>();
  private audits: SettingsAuditInput[] = [];
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly identityStore: IdentityStoreService,
    private readonly auditWriter?: SettingsAuditWriter,
  ) {}

  auditLog(): SettingsAuditInput[] { return [...this.audits]; }

  /** Test seed/inspection helpers (memory mode only). */
  seedAgent(
    tenantId: string, handle: string,
    status: SettingsAgentStatus = 'active',
    displayName: string | null = null,
    title: string | null = null,
  ): SettingsAgentRow {
    const now = new Date();
    const row: AgentRecord = {
      id: randomUUID(), tenantId, handle, displayName, title, status,
      createdAt: now, updatedAt: now, seq: ++this.seq,
    };
    this.agents.set(row.id, row);
    return stripAgent(row);
  }

  seedToken(
    agent: SettingsAgentRow,
    overrides: Partial<SettingsTokenRow> = {},
  ): SettingsTokenRow {
    const row: TokenRecord = {
      id: randomUUID(), tenantId: agent.tenantId, agentId: agent.id,
      tokenPrefix: 'kr_seed', scope: 'messaging', revokedAt: null,
      rotatedAt: null, expiresAt: null, lastUsedAt: null,
      createdAt: new Date(), ...overrides,
      seq: ++this.seq, tokenHash: 'seeded-hash-not-a-secret',
    };
    this.tokens.set(row.id, row);
    return stripToken(row);
  }

  hasAgentHandle(handle: string): boolean {
    return [...this.agents.values()].some((a) => a.handle === handle);
  }

  /**
   * Tenant-scoped agent lookup for the memory Settings S3 store,
   * which shares this registry in memory mode (one agent table).
   */
  findAgentInTenant(
    tenantId: string, agentId: string,
  ): SettingsAgentRow | null {
    const agent = this.agents.get(agentId);
    return agent && agent.tenantId === tenantId
      ? stripAgent(agent, this.activeTokenCount(agent)) : null;
  }

  /** Codes still usable once the agent is active: not revoked,
   *  not expired (either scope), tenant-scoped like listTokens. */
  private activeTokenCount(agent: AgentRecord): number {
    const now = Date.now();
    return [...this.tokens.values()].filter((t) =>
      t.agentId === agent.id && t.tenantId === agent.tenantId &&
      t.revokedAt === null &&
      (t.expiresAt === null || t.expiresAt.getTime() > now)).length;
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      const snapshot = {
        agents: structuredClone(this.agents),
        tokens: structuredClone(this.tokens),
        audits: [...this.audits],
        seq: this.seq,
      };
      try {
        return await fn();
      } catch (err) {
        this.agents = snapshot.agents;
        this.tokens = snapshot.tokens;
        this.audits = snapshot.audits;
        this.seq = snapshot.seq;
        throw err;
      }
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async requireOwner(actor: SettingsAgentActor): Promise<void> {
    const member = await this.identityStore.getMembership(
      actor.organizationId, actor.userId);
    if (!member || member.status !== 'active' || member.role !== 'owner') {
      throw settingsAgentsForbidden();
    }
  }

  private async audit(input: SettingsAuditInput): Promise<void> {
    if (this.auditWriter) { await this.auditWriter(input); return; }
    this.audits.push(input);
  }

  private agentInTenant(
    actor: SettingsAgentActor, agentId: string,
  ): AgentRecord | null {
    const agent = this.agents.get(agentId);
    return agent && agent.tenantId === actor.organizationId ? agent : null;
  }

  listAgents(actor: SettingsAgentActor, page: SettingsPage) {
    return this.run(async () => {
      await this.requireOwner(actor);
      const rows = [...this.agents.values()]
        .filter((a) => a.tenantId === actor.organizationId)
        .sort((a, b) => a.seq - b.seq);
      return {
        rows: rows.slice(page.offset, page.offset + page.limit)
          .map((row) => stripAgent(row, this.activeTokenCount(row))),
        total: rows.length,
      };
    });
  }

  getAgent(actor: SettingsAgentActor, agentId: string) {
    return this.run(async () => {
      await this.requireOwner(actor);
      const agent = this.agentInTenant(actor, agentId);
      return agent
        ? stripAgent(agent, this.activeTokenCount(agent)) : null;
    });
  }

  createAgent(
    actor: SettingsAgentActor,
    input: { handle: string; displayName: string | null; title?: string | null },
  ) {
    return this.run(async () => {
      await this.requireOwner(actor);
      if (this.hasAgentHandle(input.handle)) {
        throw new DuplicateError(
          `Agent handle already exists: ${input.handle}`,
          { field: 'handle' },
        );
      }
      const id = randomUUID();
      await this.audit(settingsAudit(
        actor, 'agent.create', 'agent', id, { handle: input.handle }));
      const now = new Date();
      const row: AgentRecord = {
        id, tenantId: actor.organizationId, handle: input.handle,
        displayName: input.displayName, title: input.title ?? null,
        status: 'active',
        createdAt: now, updatedAt: now, seq: ++this.seq,
      };
      this.agents.set(id, row);
      return stripAgent(row);
    });
  }

  setAgentStatus(
    actor: SettingsAgentActor, agentId: string,
    status: SettingsAgentStatus,
  ) {
    return this.run(async () => {
      await this.requireOwner(actor);
      const agent = this.agentInTenant(actor, agentId);
      if (!agent) return null;
      if (agent.status === status) {
        return stripAgent(agent, this.activeTokenCount(agent));
      }
      await this.audit(settingsAudit(
        actor, status === 'suspended' ? 'agent.suspend' : 'agent.update',
        'agent', agent.id, { handle: agent.handle, status }));
      agent.status = status;
      agent.updatedAt = new Date();
      return stripAgent(agent, this.activeTokenCount(agent));
    });
  }

  listTokens(actor: SettingsAgentActor, agentId: string, page: SettingsPage) {
    return this.run(async () => {
      await this.requireOwner(actor);
      const agent = this.agentInTenant(actor, agentId);
      if (!agent) return null;
      const rows = [...this.tokens.values()]
        .filter((t) => t.agentId === agent.id &&
          t.tenantId === actor.organizationId)
        .sort((a, b) => b.seq - a.seq);
      return {
        rows: rows.slice(page.offset, page.offset + page.limit)
          .map(stripToken),
        total: rows.length,
      };
    });
  }

  issueToken(
    actor: SettingsAgentActor, agentId: string,
    input: { tokenHash: string; tokenPrefix: string },
  ) {
    return this.run(async () => {
      await this.requireOwner(actor);
      const agent = this.agentInTenant(actor, agentId);
      if (!agent) return null;
      const id = randomUUID();
      await this.audit(settingsAudit(
        actor, 'token.issue', 'token', id, {
          agentId: agent.id, agentHandle: agent.handle, scope: 'messaging',
        }));
      const row: TokenRecord = {
        id, tenantId: actor.organizationId, agentId: agent.id,
        tokenPrefix: input.tokenPrefix, scope: 'messaging',
        revokedAt: null, rotatedAt: null, expiresAt: null,
        lastUsedAt: null, createdAt: new Date(),
        seq: ++this.seq, tokenHash: input.tokenHash,
      };
      this.tokens.set(id, row);
      return stripToken(row);
    });
  }

  rotateToken(
    actor: SettingsAgentActor, tokenId: string,
    input: { tokenHash: string; tokenPrefix: string },
  ) {
    return this.run(async () => {
      await this.requireOwner(actor);
      const old = this.tokens.get(tokenId);
      if (!old || old.tenantId !== actor.organizationId) return null;
      // Settings must not issue admin scope, including via rotate:
      // reject before audit/mutation (legacy /admin path rotates).
      if (old.scope === 'admin') {
        throw settingsAdminTokenRotateForbidden();
      }
      if (old.revokedAt !== null) {
        throw new DuplicateError('Token already revoked', { tokenId });
      }
      const agent = this.agents.get(old.agentId);
      const id = randomUUID();
      await this.audit(settingsAudit(
        actor, 'token.rotate', 'token', id, {
          rotatedId: old.id, agentId: old.agentId,
          agentHandle: agent?.handle ?? null, scope: 'messaging',
        }));
      const now = new Date();
      const row: TokenRecord = {
        id, tenantId: old.tenantId, agentId: old.agentId,
        tokenPrefix: input.tokenPrefix, scope: 'messaging',
        revokedAt: null, rotatedAt: null, expiresAt: old.expiresAt,
        lastUsedAt: null, createdAt: now,
        seq: ++this.seq, tokenHash: input.tokenHash,
      };
      this.tokens.set(id, row);
      old.rotatedAt = now;
      old.revokedAt = now;
      return { created: stripToken(row), rotatedId: old.id };
    });
  }

  revokeToken(actor: SettingsAgentActor, tokenId: string) {
    return this.run(async () => {
      await this.requireOwner(actor);
      const token = this.tokens.get(tokenId);
      if (!token || token.tenantId !== actor.organizationId) return null;
      if (token.revokedAt !== null) return stripToken(token);
      await this.audit(settingsAudit(
        actor, 'token.revoke', 'token', token.id,
        { agentId: token.agentId, scope: token.scope }));
      token.revokedAt = new Date();
      return stripToken(token);
    });
  }
}

function stripAgent(
  row: AgentRecord, activeTokenCount = 0,
): SettingsAgentRow {
  return {
    id: row.id, tenantId: row.tenantId, handle: row.handle,
    displayName: row.displayName, title: row.title ?? null,
    status: row.status, activeTokenCount,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
}

function stripToken(row: TokenRecord): SettingsTokenRow {
  return {
    id: row.id, tenantId: row.tenantId, agentId: row.agentId,
    tokenPrefix: row.tokenPrefix, scope: row.scope,
    revokedAt: row.revokedAt, rotatedAt: row.rotatedAt,
    expiresAt: row.expiresAt, lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
  };
}
