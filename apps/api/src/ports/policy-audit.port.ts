/**
 * Cross-module ports (interfaces + injection tokens) for the services
 * Worker A owns (PolicyService / AuditService / AgentsService).
 *
 * Consumers (MessagingService, QueueService, RetentionService) inject
 * only these tokens, never the owning classes. `PortsModule` binds
 * each token to Worker A's real service:
 * - `POLICY_CHECKER` -> `PolicyService.canMessage` (allowlist, ADR-0009).
 * - `AUDIT_LOGGER` -> `AuditService` via a small adapter (`log` maps to
 *   `record`; `purgeExpired` matches Worker A's signature exactly).
 * - `AGENT_RESOLVER` -> `AgentsService.findByHandle` / `findById` /
 *   `findByIds` (entity lookups, null when missing).
 *
 * There are deliberately NO default implementations here: an
 * allow-all policy default must never ship, and the audit/agent
 * stand-ins from the parallel-work phase were removed at merge time.
 * If a consumer is tested in isolation, the test provides its own
 * stub for the token it needs.
 */
import { Agent } from '../database/entities/agent.entity';

export const POLICY_CHECKER = 'POLICY_CHECKER';
export const AUDIT_LOGGER = 'AUDIT_LOGGER';
export const AGENT_RESOLVER = 'AGENT_RESOLVER';

/** Minimal allowlist check: may `sender` message `recipient`? */
export interface IPolicyChecker {
  canMessage(senderAgentId: string, recipientAgentId: string): Promise<boolean>;
}

/** Minimal audit surface: append a metadata-only row; purge old rows. */
export interface IAuditLogger {
  log(input: {
    tenantId: string;
    actor: string;
    actorAgentId?: string | null;
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    metadata?: Record<string, unknown> | null;
  }): Promise<void>;
  /**
   * Delete audit rows older than the retention TTL (30 days) relative
   * to `now`; returns rows deleted. Signature matches Worker A
   * `AuditService.purgeExpired(now)` (it computes the cutoff itself).
   */
  purgeExpired(now?: Date, tenantId?: string): Promise<number>;
}

/** Minimal agent lookup: resolve handles/ids without the agents module. */
export interface IAgentResolver {
  findByHandle(handle: string): Promise<Agent | null>;
  findById(id: string): Promise<Agent | null>;
  /** Returns a map id -> agent for the ids found (missing ids absent). */
  findByIds(ids: string[]): Promise<Map<string, Agent>>;
}
