/**
 * AuditService — metadata-only audit log (`audit_logs`).
 *
 * Contract: rest.md §5.9, specification §3.2 FR-A7.
 *
 * - Every record is METADATA ONLY: actor, snake_case action
 *   (e.g. `token.issue`), targetType/targetId, metadata JSONB.
 * - The audit log NEVER contains message content, token plaintext/hash,
 *   or any other secret. `record()` sanitises metadata defensively:
 *   any key that looks like a secret or content field is dropped
 *   before the row is written, so a careless caller cannot leak one.
 * - Retention is 30 days (`AUDIT_LOG_TTL_DAYS`). `purgeExpired()` is the
 *   delete function the retention job (Worker B) calls; this module owns
 *   no scheduler.
 */
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, EntityManager, Repository } from 'typeorm';
import { AuditLog } from '../database/entities/audit-log.entity';
import { AUDIT_LOG_TTL_DAYS } from '@kanso-relay/shared';
import { normalizePagination, paginate, type PaginatedResult } from '../common/pagination';
import { ValidationError } from '../common/errors';

/** Metadata keys that must never reach the audit log (case-insensitive substring match). */
const FORBIDDEN_METADATA_KEYS = [
  'token',
  'password',
  'secret',
  'masterkey',
  'master_key',
  'ciphertext',
  'nonce',
  'content',
  'text',
  'body',
  'message',
];

/** Recursively drop forbidden keys from a metadata value (max depth 3). */
export function sanitizeAuditMetadata(
  value: unknown,
  depth = 0,
): Record<string, unknown> | null {
  if (value === null || value === undefined || typeof value !== 'object') {
    return null;
  }
  if (depth > 3 || Array.isArray(value)) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_METADATA_KEYS.some((bad) => lower.includes(bad))) {
      continue;
    }
    out[key] =
      v !== null && typeof v === 'object' && !Array.isArray(v)
        ? sanitizeAuditMetadata(v, depth + 1)
        : v;
  }
  return out;
}

export interface RecordAuditInput {
  tenantId: string;
  /** Who acted: agent handle (e.g. `muse-hanah`), `admin`, or `system`. */
  actor: string;
  /** Acting agent id, when the actor is an agent. Null for `system`. */
  actorAgentId?: string | null;
  /** snake_case action, e.g. `token.issue`, `agent.suspend`. */
  action: string;
  /** Target kind, e.g. `agent`, `token`, `allowlist`. */
  targetType?: string | null;
  /** Target id (uuid or identifier string). */
  targetId?: string | null;
  /** Extra metadata — sanitised before write; never content or secrets. */
  metadata?: Record<string, unknown> | null;
}

export interface AuditLogDto {
  id: string;
  actor: string;
  actorAgentId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface ListAuditFilters {
  tenantId?: string;
  actor?: string;
  action?: string;
  targetType?: string;
  targetId?: string;
  /** ISO 8601 lower bound (inclusive) on createdAt. */
  from?: string;
  /** ISO 8601 upper bound (inclusive) on createdAt. */
  to?: string;
  limit?: unknown;
  offset?: unknown;
}

export function toAuditLogDto(row: AuditLog): AuditLogDto {
  return {
    id: row.id,
    actor: row.actor,
    actorAgentId: row.actorAgentId,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    metadata: row.metadata,
    createdAt: row.createdAt.toISOString(),
  };
}

@Injectable()
export class AuditService {
  constructor(
    @InjectRepository(AuditLog)
    private readonly auditLogs: Repository<AuditLog>,
  ) {}

  /**
   * Write one metadata-only audit row. Never throws for bad metadata — it is sanitised.
   *
   * When `manager` is supplied (a caller running inside a
   * `DataSource.transaction`), the row is written through that manager so
   * it commits or rolls back together with the caller's other writes.
   * Sanitisation applies identically on both paths.
   */
  async record(input: RecordAuditInput, manager?: EntityManager): Promise<AuditLog> {
    const repo = manager ? manager.getRepository(AuditLog) : this.auditLogs;
    const row = repo.create({
      actor: input.actor,
      actorAgentId: input.actorAgentId ?? null,
      action: input.action,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      metadata: sanitizeAuditMetadata(input.metadata),
      tenantId: input.tenantId,
    });
    return repo.save(row);
  }

  /** List audit rows (newest first) with the rest.md §5.9 filters. */
  async list(
    filters: ListAuditFilters,
  ): Promise<PaginatedResult<AuditLogDto>> {
    const { limit, offset } = normalizePagination(filters);
    const where: Record<string, unknown> = {};
    if (filters.tenantId !== undefined) where.tenantId = filters.tenantId;
    if (filters.actor !== undefined) where.actor = filters.actor;
    if (filters.action !== undefined) where.action = filters.action;
    if (filters.targetType !== undefined) where.targetType = filters.targetType;
    if (filters.targetId !== undefined) where.targetId = filters.targetId;

    const from = parseIsoDate(filters.from, 'from');
    const to = parseIsoDate(filters.to, 'to');
    if (from !== undefined || to !== undefined) {
      where.createdAt = Between(
        from ?? new Date(0),
        to ?? new Date('9999-12-31T23:59:59.999Z'),
      );
    }

    const [rows, total] = await this.auditLogs.findAndCount({
      where,
      // Stable pagination: id breaks createdAt ties (plan S3a).
      order: { createdAt: 'DESC', id: 'DESC' },
      take: limit,
      skip: offset,
    });
    return paginate(rows.map(toAuditLogDto), total, { limit, offset });
  }

  /**
   * Delete audit rows older than the retention TTL (30 days).
   * Called by the retention job (Worker B); this module owns no scheduler.
   * Returns the number of rows deleted.
   */
  async purgeExpired(now: Date = new Date(), tenantId?: string): Promise<number> {
    const cutoff = new Date(now.getTime() - AUDIT_LOG_TTL_DAYS * 24 * 60 * 60 * 1000);
    const qb = this.auditLogs.createQueryBuilder().delete()
      .where('created_at < :cutoff', { cutoff });
    if (tenantId) qb.andWhere('tenant_id = :tenantId', { tenantId });
    const result = await qb.execute();
    return result.affected ?? 0;
  }
}

function parseIsoDate(value: string | undefined, field: 'from' | 'to'): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ValidationError(`Invalid ${field}: must be an ISO 8601 date`, { field });
  }
  return date;
}
