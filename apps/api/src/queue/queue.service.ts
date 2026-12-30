import { Inject, Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CryptoService } from '../crypto/crypto.service';
import {
  AGENT_RESOLVER,
  AUDIT_LOGGER,
  IAuditLogger,
  IAgentResolver,
} from '../ports/policy-audit.port';
import { CLAIM_LEASE_SECONDS } from '@kanso-relay/shared';
import { QueueAck } from './queue-ack';
import {
  AcquireMailboxFenceInput,
  MailboxFenceOps,
  MailboxFenceStatus,
} from './mailbox-fence';
import { QueueClaim } from './queue-claim';
import { QueueMappers } from './queue-mappers';
import { QueueReads } from './queue-reads';
import { QueueRequeue } from './queue-requeue';
import {
  AckResponse,
  ClaimResponse,
  InboxMessageDto,
  ListEntriesQuery,
  ListQuery,
  Paginated,
  QueueDepth,
  QueueEntryDto,
  RenewResponse,
  RequeueResult,
  ShadowSummary,
  queueBackoffSeconds,
} from './queue.types';

export type { MailboxFenceStatus } from './mailbox-fence';
export type {
  AckResponse,
  ClaimResponse,
  InboxMessageDto,
  ListEntriesQuery,
  ListQuery,
  Paginated,
  QueueDepth,
  QueueEntryDto,
  RenewResponse,
  RequeueResult,
  ShadowSummary,
} from './queue.types';

/**
 * QueueService — claim/lease, ack, retry/requeue and dead-letter.
 * Owns `queue_entries` and `processed_events`. Delivery is
 * at-least-once with idempotent processing, never exactly-once.
 * Every caller-scoped method only touches that recipient's entries.
 */
@Injectable()
export class QueueService {
  private readonly logger = new Logger(QueueService.name);
  private readonly requeueOps: QueueRequeue;
  private readonly claimOps: QueueClaim;
  private readonly ackOps: QueueAck;
  private readonly readOps: QueueReads;
  private readonly fenceOps: MailboxFenceOps;
  private readonly mappers: QueueMappers;

  constructor(
    dataSource: DataSource,
    crypto: CryptoService,
    @Inject(AGENT_RESOLVER) agents: IAgentResolver,
    @Inject(AUDIT_LOGGER) audit: IAuditLogger,
  ) {
    const mappers = new QueueMappers(dataSource, crypto, agents, this.logger);
    this.mappers = mappers;
    this.requeueOps = new QueueRequeue(dataSource, audit, this.logger);
    this.claimOps = new QueueClaim(dataSource, this.requeueOps);
    this.ackOps = new QueueAck(dataSource);
    this.fenceOps = new MailboxFenceOps(dataSource);
    this.readOps = new QueueReads(dataSource, mappers, (agentId, now) =>
      this.requeueOps.requeueExpired(agentId, now),
    );
  }

  static backoffSeconds(attemptCount: number): number {
    return queueBackoffSeconds(attemptCount);
  }

  requeueExpired(
    recipientAgentId?: string,
    now: Date = new Date(),
  ): Promise<RequeueResult> {
    return this.requeueOps.requeueExpired(recipientAgentId, now);
  }

  async claim(
    recipientAgentId: string,
    limit?: number,
    registrationId?: string,
  ): Promise<ClaimResponse> {
    const { claimed, attempts, batchId, leasedUntil } =
      await this.claimOps.claim(recipientAgentId, limit, registrationId);
    const entries = await this.mappers.toEntryDtos(claimed);
    for (const entry of entries) {
      entry.deliveryAttempt = attempts.get(entry.id) ?? null;
    }
    const messages = await this.mappers.toInboxMessages(claimed);
    return {
      batchId,
      leaseSeconds: CLAIM_LEASE_SECONDS,
      leasedUntil: leasedUntil.toISOString(),
      entries,
      messages,
      count: claimed.length,
    };
  }

  renew(agentId: string, batchId: string): Promise<RenewResponse> {
    return this.claimOps.renew(agentId, batchId);
  }

  ack(
    agentId: string,
    batchId: string,
    entryIds: string[],
  ): Promise<AckResponse> {
    return this.ackOps.ack(agentId, batchId, entryIds);
  }

  ackByMessageIds(
    agentId: string,
    messageIds: string[],
  ): Promise<AckResponse> {
    return this.ackOps.ackByMessageIds(agentId, messageIds);
  }

  listEntries(
    agentId: string,
    query: ListEntriesQuery,
  ): Promise<Paginated<QueueEntryDto>> {
    return this.readOps.listEntries(agentId, query);
  }

  inbox(
    agentId: string,
    query: ListEntriesQuery,
  ): Promise<{
    messages: InboxMessageDto[];
    total: number;
    limit: number;
    offset: number;
  }> {
    return this.readOps.inbox(agentId, query);
  }

  /** Passive own-recipient shadow counts; see QueueReads.shadowSummary. */
  shadowSummary(
    agentId: string,
    tenantId: string,
    senderAgentIds: string[],
  ): Promise<ShadowSummary> {
    return this.readOps.shadowSummary(agentId, tenantId, senderAgentIds);
  }

  /** Own-recipient mailbox fence (ADR-0044); see mailbox-fence.ts. */
  acquireMailboxFence(
    agentId: string, tenantId: string, input: AcquireMailboxFenceInput,
  ): Promise<MailboxFenceStatus> {
    return this.fenceOps.acquire(agentId, tenantId, input);
  }

  mailboxFenceStatus(agentId: string, tenantId: string): Promise<MailboxFenceStatus> {
    return this.fenceOps.status(agentId, tenantId);
  }

  releaseMailboxFence(
    agentId: string, tenantId: string, epoch: number,
  ): Promise<MailboxFenceStatus> {
    return this.fenceOps.release(agentId, tenantId, epoch);
  }

  queueDepth(tenantId: string): Promise<QueueDepth> {
    return this.readOps.queueDepth(tenantId);
  }

  listDeadLetter(query: ListQuery & { tenantId: string }): Promise<Paginated<QueueEntryDto>> {
    return this.readOps.listDeadLetter(query);
  }
}
