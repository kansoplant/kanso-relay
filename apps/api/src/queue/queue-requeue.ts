import { Logger } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { DEAD_LETTER_TTL_DAYS, MAX_QUEUE_ATTEMPTS, REQUEUE_BACKOFF_BASE_SECONDS, REQUEUE_BACKOFF_MAX_SECONDS } from '@kanso-relay/shared';
import { Message, MessageStatus } from '../database/entities/message.entity';
import { QueueEntry, QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { IAuditLogger } from '../ports/policy-audit.port';
import { auditQueueBestEffort } from './queue-audit';
import {
  NO_BLOCKING_ATTEMPT_SQL,
  expireAttempts,
} from '../delivery/delivery-attempts';
import { RequeueResult, addDays } from './queue.types';

/** Expired-lease requeue and dead-letter transitions. */
export class QueueRequeue {
  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: IAuditLogger,
    private readonly logger: Logger,
  ) {}

  async requeueExpired(
    recipientAgentId?: string,
    now: Date = new Date(),
  ): Promise<RequeueResult> {
    const result = await this.dataSource.transaction(async (manager) => {
      // S1: admitted attempts with an expired lease become
      // in_doubt holds first; they must never requeue (§6.1).
      await expireAttempts(manager, recipientAgentId, now);
      const requeuedRows = await this.requeueExpiredBatch(
        manager,
        recipientAgentId,
        now,
        false,
      );
      const deadRows = await this.requeueExpiredBatch(
        manager,
        recipientAgentId,
        now,
        true,
      );
      for (const messageId of new Set(deadRows.map((r) => r.message_id))) {
        await this.syncDeadLetterMessage(manager, messageId);
      }
      const deadByTenant = new Map<string, number>();
      for (const r of deadRows) deadByTenant.set(r.tenant_id, (deadByTenant.get(r.tenant_id) ?? 0) + 1);
      return { requeued: requeuedRows.length, deadLettered: deadRows.length, deadByTenant };
    });

    const { deadByTenant, ...counts } = result;
    for (const [tenantId, rows] of deadByTenant) {
      await auditQueueBestEffort(this.audit, this.logger, {
        tenantId,
        actor: 'system',
        actorAgentId: null,
        action: 'queue.dead_letter',
        targetType: 'queue_entry',
        targetId: recipientAgentId ?? null,
        metadata: {
          deadLettered: rows,
          recipientAgentId: recipientAgentId ?? null,
        },
      });
    }
    return counts;
  }

  // ---- Claim -------------------------------------------------------------

  /**
   * Atomically claim pending entries as one batch: requeues this
   * recipient's expired leases first, then claims up to `limit`
   * (default: all pending, max `MAX_CLAIM_LIMIT` = 100) with one shared
   * `batchId` and a 300 s lease, in a single transaction. The pending
   * select uses `FOR UPDATE SKIP LOCKED` so concurrent claims cannot
   * take the same entry. An empty claim still returns 200 with a fresh
   * `batchId` and `count: 0`.

  /**
   * Requeue logic operating on a transaction manager (used inside claim).
   * Same atomic `UPDATE ... RETURNING` branches as
   * {@link requeueExpired}; no audit here (claim is not the place that
   * reports dead letters — the standalone `requeueExpired` audits).
   */
  async requeueExpiredInTx(
    manager: EntityManager,
    recipientAgentId: string,
    now: Date,
  ): Promise<RequeueResult> {
    await expireAttempts(manager, recipientAgentId, now);
    const requeuedRows = await this.requeueExpiredBatch(
      manager,
      recipientAgentId,
      now,
      false,
    );
    const deadRows = await this.requeueExpiredBatch(
      manager,
      recipientAgentId,
      now,
      true,
    );
    for (const messageId of new Set(deadRows.map((r) => r.message_id))) {
      await this.syncDeadLetterMessage(manager, messageId);
    }
    return { requeued: requeuedRows.length, deadLettered: deadRows.length };
  }

  /**
   * One atomic requeue branch: a single conditional
   * `UPDATE ... RETURNING` that moves every claimed entry of this
   * recipient whose lease expired — to `pending` (requeue branch,
   * `attempt_count < MAX_QUEUE_ATTEMPTS`, with the same backoff as
   * `QueueService.backoffSeconds` computed in SQL) or to
   * `dead_letter` (dead-letter branch, `attempt_count >=
   * MAX_QUEUE_ATTEMPTS`). The UPDATE itself is the claim check, so
   * concurrent callers can each move an entry at most once; the
   * RETURNING rows are the authoritative result.
   */
  private async requeueExpiredBatch(
    manager: EntityManager,
    recipientAgentId: string | undefined,
    now: Date,
    deadLetter: boolean,
  ): Promise<{ id: string; message_id: string; tenant_id: string }[]> {
    if (deadLetter) {
      const recipientPredicate = recipientAgentId
        ? 'AND recipient_agent_id = $3'
        : '';
      // NOTE: for UPDATE/DELETE TypeORM returns [rows, rowCount], not
      // the rows array itself — destructure the first element.
      const [rows]: [{ id: string; message_id: string; tenant_id: string }[], number] =
        await manager.query(
          `UPDATE queue_entries
            SET status = 'dead_letter', batch_id = NULL, claimed_by = NULL,
                claimed_at = NULL, leased_until = NULL, next_retry_at = NULL
          WHERE status = 'claimed'
            AND leased_until IS NOT NULL AND leased_until <= $1
            AND attempt_count >= $2 ${recipientPredicate}
            AND ${NO_BLOCKING_ATTEMPT_SQL}
          RETURNING id, message_id, tenant_id`,
          recipientAgentId
            ? [now, MAX_QUEUE_ATTEMPTS, recipientAgentId]
            : [now, MAX_QUEUE_ATTEMPTS],
        );
      return rows;
    }
    const recipientPredicate = recipientAgentId
      ? 'AND recipient_agent_id = $5'
      : '';
    const [rows]: [{ id: string; message_id: string; tenant_id: string }[], number] =
      await manager.query(
        `UPDATE queue_entries
          SET status = 'pending', batch_id = NULL, claimed_by = NULL,
              claimed_at = NULL, leased_until = NULL,
              next_retry_at = $1 + make_interval(secs => LEAST($2 * power(2, greatest(0, attempt_count - 1)), $3))
        WHERE status = 'claimed'
          AND leased_until IS NOT NULL AND leased_until <= $1
          AND attempt_count < $4 ${recipientPredicate}
          AND ${NO_BLOCKING_ATTEMPT_SQL}
        RETURNING id, message_id, tenant_id`,
        recipientAgentId
          ? [
              now,
              REQUEUE_BACKOFF_BASE_SECONDS,
              REQUEUE_BACKOFF_MAX_SECONDS,
              MAX_QUEUE_ATTEMPTS,
              recipientAgentId,
            ]
          : [
              now,
              REQUEUE_BACKOFF_BASE_SECONDS,
              REQUEUE_BACKOFF_MAX_SECONDS,
              MAX_QUEUE_ATTEMPTS,
            ],
      );
    return rows;
  }

  /**
   * When every entry of a message is terminal with at least one
   * dead-lettered, the message is `dead_letter` and kept 14 days from
   * creation (so dead entries survive their full retention window).
   */
  private async syncDeadLetterMessage(
    manager: EntityManager,
    messageId: string,
  ): Promise<void> {
    const repo = manager.getRepository(QueueEntry);
    const open = await repo.count({
      where: {
        messageId,
        status: In([QueueEntryStatus.Pending, QueueEntryStatus.Claimed]),
      },
    });
    if (open !== 0) return;
    const dead = await repo.count({
      where: { messageId, status: QueueEntryStatus.DeadLetter },
    });
    if (dead === 0) return;
    const messageRepo = manager.getRepository(Message);
    const message = await messageRepo.findOne({ where: { id: messageId } });
    if (!message || message.status === MessageStatus.DeadLetter) return;
    message.status = MessageStatus.DeadLetter;
    // Dead-letter is a queue outcome, not shared-retention expiry:
    // human-participant messages (expiresAt null) stay retained.
    if (message.expiresAt) {
      const deadLetterExpiry = addDays(message.createdAt, DEAD_LETTER_TTL_DAYS);
      if (message.expiresAt < deadLetterExpiry) {
        message.expiresAt = deadLetterExpiry;
      }
    }
    await messageRepo.save(message);
  }
}
