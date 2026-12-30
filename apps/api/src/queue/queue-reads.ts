import { DataSource } from 'typeorm';
import { QueueEntry, QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { QueueMappers } from './queue-mappers';
import {
  DeliveryRouteMode,
  DeliveryRouteOwnership,
} from '../database/entities/delivery-registration.entity';
import {
  InboxMessageDto,
  ListEntriesQuery,
  ListQuery,
  Paginated,
  QueueDepth,
  QueueEntryDto,
  RequeueResult,
  ShadowSummary,
  normalizePaging,
} from './queue.types';

/** Caller-scoped queue reads plus admin depth/dead-letter metadata. */
export class QueueReads {
  constructor(
    private readonly dataSource: DataSource,
    private readonly mappers: QueueMappers,
    private readonly requeueExpired: (
      recipientAgentId?: string,
      now?: Date,
    ) => Promise<RequeueResult>,
  ) {}

  async listEntries(
    agentId: string,
    query: ListEntriesQuery,
  ): Promise<Paginated<QueueEntryDto>> {
    await this.requeueExpired(agentId);
    const { limit, offset } = normalizePaging(query);
    const where: { recipientAgentId: string; status?: QueueEntryStatus } = {
      recipientAgentId: agentId,
    };
    if (query.status) where.status = query.status;
    const repo = this.dataSource.getRepository(QueueEntry);
    const [rows, total] = await repo.findAndCount({
      where,
      order: { createdAt: 'ASC' },
      skip: offset,
      take: limit,
    });
    return {
      data: await this.mappers.toEntryDtos(rows),
      total,
      limit,
      offset,
    };
  }

  /**
   * MCP `inbox` semantics (docs/api/mcp.md §3.3): the caller's entries
   * with decrypted content. Read-only — it does not claim.
   */
  async inbox(
    agentId: string,
    query: ListEntriesQuery,
  ): Promise<{
    messages: InboxMessageDto[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const page = await this.listEntries(agentId, query);
    let entries = await this.mappers.loadEntriesByIds(
      page.data.map((d) => d.id),
    );
    // S1 cutover: pending content for an admission_required
    // recipient is only released through claim+admission, never by
    // a legacy inbox pull that could inject around the grant.
    const route = await this.dataSource
      .getRepository(DeliveryRouteOwnership)
      .findOne({ where: { recipientAgentId: agentId } });
    if (route?.routeMode === DeliveryRouteMode.AdmissionRequired) {
      entries = entries.filter(
        (e) => e.status !== QueueEntryStatus.Pending,
      );
    }
    const messages = await this.mappers.toInboxMessages(entries);
    return { messages, total: page.total, limit: page.limit, offset: page.offset };
  }

  /**
   * Shadow summary (ADR-0041, AC-04): ONE SELECT of own-recipient
   * counts restricted to the explicit sender allowlist. Handler-
   * passive in the queue module: no requeueExpired, claim/renew/ACK,
   * audit write or content read. Recipient and tenant come from the
   * authenticated token, never parameters. Counts, sender scope and
   * snapshotAt come from the same statement (one snapshot).
   */
  async shadowSummary(
    agentId: string,
    tenantId: string,
    senderAgentIds: string[],
  ): Promise<ShadowSummary> {
    const rows: {
      pending: string;
      claimed: string;
      deadLetter: string;
      snapshotAt: Date | string;
    }[] = await this.dataSource.query(
      `SELECT COUNT(*) FILTER (WHERE qe.status = 'pending') AS pending,
              COUNT(*) FILTER (WHERE qe.status = 'claimed') AS claimed,
              COUNT(*) FILTER (WHERE qe.status = 'dead_letter') AS "deadLetter",
              now() AS "snapshotAt"
         FROM queue_entries qe
         JOIN messages m ON m.id = qe.message_id
        WHERE qe.recipient_agent_id = $1 AND qe.tenant_id = $2
          AND m.tenant_id = $2
          AND m.sender_agent_id = ANY($3::uuid[])`,
      [agentId, tenantId, senderAgentIds],
    );
    const row = rows[0];
    return {
      version: 1,
      senderAgentIds: [...senderAgentIds],
      snapshotAt: new Date(row.snapshotAt).toISOString(),
      counts: {
        pending: Number(row.pending),
        claimed: Number(row.claimed),
        deadLetter: Number(row.deadLetter),
      },
    };
  }

  /** Queue depth for one tenant + its agents (admin/health). */
  async queueDepth(tenantId: string): Promise<QueueDepth> {
    const rows: {
      agentId: string;
      handle: string;
      pending: string;
      claimed: string;
      deadLetter: string;
    }[] = await this.dataSource.query(
      `SELECT a.id AS "agentId", a.handle AS handle,
              COUNT(*) FILTER (WHERE qe.status = 'pending') AS pending,
              COUNT(*) FILTER (WHERE qe.status = 'claimed') AS claimed,
              COUNT(*) FILTER (WHERE qe.status = 'dead_letter') AS "deadLetter"
         FROM agents a
         LEFT JOIN queue_entries qe ON qe.recipient_agent_id = a.id
            AND qe.tenant_id = a.tenant_id
        WHERE a.tenant_id = $1
        GROUP BY a.id, a.handle
        ORDER BY a.handle ASC`,
      [tenantId],
    );
    const byAgent = rows.map((r) => ({
      agentId: r.agentId,
      handle: r.handle,
      pending: Number(r.pending),
      claimed: Number(r.claimed),
      deadLetter: Number(r.deadLetter),
    }));
    return {
      totalPending: byAgent.reduce((s, a) => s + a.pending, 0),
      totalClaimed: byAgent.reduce((s, a) => s + a.claimed, 0),
      totalDeadLetter: byAgent.reduce((s, a) => s + a.deadLetter, 0),
      byAgent,
    };
  }

  /** Dead-letter entries (metadata only, admin). */
  async listDeadLetter(query: ListQuery & { tenantId: string }): Promise<Paginated<QueueEntryDto>> {
    const { limit, offset } = normalizePaging(query);
    const repo = this.dataSource.getRepository(QueueEntry);
    const [rows, total] = await repo.findAndCount({
      where: { status: QueueEntryStatus.DeadLetter, tenantId: query.tenantId },
      order: { createdAt: 'DESC' },
      skip: offset,
      take: limit,
    });
    return { data: await this.mappers.toEntryDtos(rows), total, limit, offset };
  }

}
