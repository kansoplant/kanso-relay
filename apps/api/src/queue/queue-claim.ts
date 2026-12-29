import { randomUUID } from 'node:crypto';
import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { CLAIM_LEASE_SECONDS, MAX_LEASE_RENEWALS } from '@kanso-relay/shared';
import { Message, MessageStatus } from '../database/entities/message.entity';
import { QueueEntry, QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { QueueRequeue } from './queue-requeue';
import { RenewResponse, UUID_RE, normalizeClaimLimit } from './queue.types';
import {
  ClaimAttemptInfo,
  NO_BLOCKING_ATTEMPT_SQL,
  assertClaimRoute,
  createAttemptsOnClaim,
  loadRouteOwnership,
} from '../delivery/delivery-attempts';
import { DeliveryError } from '../delivery/delivery.types';
import { DeliveryAttempt } from '../database/entities/delivery-attempt.entity';

/** Atomic claim and lease renewal operations. */
export class QueueClaim {
  constructor(
    private readonly dataSource: DataSource,
    private readonly requeue: QueueRequeue,
  ) {}

  async claim(
    recipientAgentId: string,
    limit?: number,
    registrationId?: string,
  ): Promise<{
    claimed: QueueEntry[];
    attempts: Map<string, ClaimAttemptInfo>;
    batchId: string;
    leasedUntil: Date;
  }> {
    const effectiveLimit = normalizeClaimLimit(limit);
    const now = new Date();
    const batchId = randomUUID();
    const leasedUntil = new Date(now.getTime() + CLAIM_LEASE_SECONDS * 1000);

    const result = await this.dataSource.transaction(async (manager) => {
      await this.requeue.requeueExpiredInTx(manager, recipientAgentId, now);
      // S1 cutover gate: admission_required recipients claim only
      // through the route's active registration (§1.4, §10.2).
      const routeBinding = await assertClaimRoute(
        manager,
        recipientAgentId,
        registrationId,
      );
      const rows: { id: string }[] = await manager.query(
        `SELECT id FROM queue_entries
          WHERE recipient_agent_id = $1 AND status = 'pending'
            AND (next_retry_at IS NULL OR next_retry_at <= $2)
            AND ${NO_BLOCKING_ATTEMPT_SQL}
          ORDER BY created_at ASC
          LIMIT $3
          FOR UPDATE SKIP LOCKED`,
        [recipientAgentId, now, effectiveLimit],
      );
      if (rows.length === 0) {
        return {
          claimed: [] as QueueEntry[],
          attempts: new Map<string, ClaimAttemptInfo>(),
        };
      }
      const ids = rows.map((r) => r.id);
      const repo = manager.getRepository(QueueEntry);
      const entries = await repo.find({ where: { id: In(ids) } });
      const byId = new Map(entries.map((e) => [e.id, e]));
      const ordered = ids
        .map((id) => byId.get(id))
        .filter((e): e is QueueEntry => e !== undefined);
      for (const entry of ordered) {
        entry.status = QueueEntryStatus.Claimed;
        entry.batchId = batchId;
        entry.claimedBy = recipientAgentId;
        entry.claimedAt = now;
        entry.leasedUntil = leasedUntil;
        entry.attemptCount += 1;
        entry.renewalCount = 0;
        entry.nextRetryAt = null;
      }
      // One UPDATE for the whole batch (Review V2 6.7): the rows are
      // already locked by the SELECT ... FOR UPDATE above.
      // `repo.save(ordered)` made TypeORM run one UPDATE per entry in
      // parallel (SubjectExecutor Promise.all) on this transaction's
      // single pg client — the `client.query()` deprecation warning
      // that pg@9 turns into an error.
      await manager.query(
        `UPDATE queue_entries
          SET status = 'claimed', batch_id = $1, claimed_by = $2,
              claimed_at = $3, leased_until = $4,
              attempt_count = attempt_count + 1, renewal_count = 0,
              next_retry_at = NULL, updated_at = $3
        WHERE id = ANY($5::uuid[])`,
        [batchId, recipientAgentId, now, leasedUntil, ordered.map((e) => e.id)],
      );
      const messageIds = [...new Set(ordered.map((e) => e.messageId))];
      for (const messageId of messageIds) {
        await this.syncDeliveredMessage(manager, messageId);
      }
      // One not_admitted attempt per entry, same transaction, so a
      // claim can never exist without its admission binding (S1 §4).
      const attempts = routeBinding
        ? await createAttemptsOnClaim(
            manager,
            ordered,
            routeBinding.route,
            routeBinding.registration,
            batchId,
          )
        : new Map<string, ClaimAttemptInfo>();
      return { claimed: ordered, attempts };
    });
    return { ...result, batchId, leasedUntil };
  }

  // ---- Lease renewal (M3, ADR-0012, FR-M4) ------------------------------

  /**
   * Extend the lease of a claimed batch by one more `CLAIM_LEASE_SECONDS`
   * (300 s) from NOW — not from the old `leasedUntil`, so rapid renews
   * cannot accumulate lease time. Only the batch owner (the recipient
   * who claimed it) may renew; only entries still `claimed` with a live
   * lease are renewed, the rest are listed in `notRenewable`.
   *
   * Failure modes (explicit, no silent extension):
   * - batch does not exist or belongs to another agent -> 404.
   * - `batchId` is not a UUID -> 422.
   * - nothing renewable because every live entry's lease already
   *   expired -> 422 (the batch will be requeued on the next read).
   * - nothing renewable because every live entry hit
   *   `MAX_LEASE_RENEWALS` -> 422 (lease cannot be held forever; a
   *   crashed worker's batch must eventually return to `pending`).
   * - nothing renewable because every entry was already acked -> 422.
   * A partial renew (some entries renewable, some not) succeeds and
   * reports both lists.
   */
  async renew(agentId: string, batchId: string): Promise<RenewResponse> {
    if (!batchId || !UUID_RE.test(batchId)) {
      throw new UnprocessableEntityException('batchId must be a UUID');
    }
    const now = new Date();
    const leasedUntil = new Date(now.getTime() + CLAIM_LEASE_SECONDS * 1000);
    const { renewed, notRenewable } = await this.dataSource.transaction(
      async (manager) => {
        const repo = manager.getRepository(QueueEntry);
        const entries = await repo.find({
          where: { batchId, recipientAgentId: agentId },
        });
        if (entries.length === 0) {
          throw new NotFoundException('Batch not found');
        }
        // S1 fencing: a batch claimed under a superseded route
        // epoch may not renew (§7.2).
        const attempt = await manager
          .getRepository(DeliveryAttempt)
          .findOne({ where: { leaseId: batchId } });
        if (attempt) {
          const route = await loadRouteOwnership(manager, agentId);
          if (!route || Number(route.routeEpoch) !== Number(attempt.routeEpoch)) {
            throw new DeliveryError(
              'stale_epoch',
              'Route epoch has moved on; lease cannot be renewed',
            );
          }
        }
        const renewed: string[] = [];
        const notRenewable: string[] = [];
        let sawExpired = false;
        let sawCapped = false;
        const toSave: QueueEntry[] = [];
        for (const entry of entries) {
          if (entry.status !== QueueEntryStatus.Claimed) {
            notRenewable.push(entry.id);
            continue;
          }
          if (!entry.leasedUntil || entry.leasedUntil <= now) {
            sawExpired = true;
            notRenewable.push(entry.id);
            continue;
          }
          if (entry.renewalCount >= MAX_LEASE_RENEWALS) {
            sawCapped = true;
            notRenewable.push(entry.id);
            continue;
          }
          entry.leasedUntil = leasedUntil;
          entry.renewalCount += 1;
          toSave.push(entry);
          renewed.push(entry.id);
        }
        if (renewed.length === 0) {
          if (sawExpired) {
            throw new UnprocessableEntityException(
              'Lease expired; the batch can no longer be renewed',
            );
          }
          if (sawCapped) {
            throw new UnprocessableEntityException(
              `Lease renewal limit reached (${MAX_LEASE_RENEWALS} renewals)`,
            );
          }
          throw new UnprocessableEntityException(
            'Batch has no live lease to renew',
          );
        }
        // One UPDATE for the batch, not `repo.save(toSave)` — see the
        // claim path (Review V2 6.7): TypeORM updates saved entities
        // in parallel on the transaction's single pg client.
        await manager.query(
          `UPDATE queue_entries
            SET leased_until = $1, renewal_count = renewal_count + 1,
                updated_at = $2
          WHERE id = ANY($3::uuid[])`,
          [leasedUntil, now, toSave.map((e) => e.id)],
        );
        return { renewed, notRenewable };
      },
    );
    return {
      batchId,
      leaseSeconds: CLAIM_LEASE_SECONDS,
      leasedUntil: leasedUntil.toISOString(),
      renewed,
      notRenewable,
    };
  }

  // ---- Ack ---------------------------------------------------------------

  /**
   * Ack entries of a claimed batch. Idempotent: a second ack for an
   * entry already acked lands in `missing` — no error, no second effect.
   * Each first ack records `processed_events`
   * (`ack:<message_id>:<agent_id>`, handler `queue.ack`). When ALL
   * entries of a message are acked, the message becomes `acked` with
   * `ackedAt = now` and `expiresAt = ackedAt + 24 h`.
   *
   * Batch-bound (CODE-REVIEW-REMEDIATION-2026-12-08, finding 4.1): an
   * ack only takes effect for entries still `claimed` under THIS
   * `batchId` with a live lease. An entry from another batch, or whose
   * lease already expired, lands in `missing` — the entry keeps its
   * current batch/lease and may still be requeued and re-claimed.
   * `404` only when the batch is unknown AND none of the entry ids
   * belong to the caller at all.
   */

  /**
   * When every entry of a message has been claimed (none pending), the
   * message is `delivered` — it was handed to all recipients' workers.
   */
  private async syncDeliveredMessage(
    manager: EntityManager,
    messageId: string,
  ): Promise<void> {
    const pending = await manager
      .getRepository(QueueEntry)
      .count({ where: { messageId, status: QueueEntryStatus.Pending } });
    if (pending !== 0) return;
    const message = await manager
      .getRepository(Message)
      .findOne({ where: { id: messageId } });
    if (message && message.status === MessageStatus.Queued) {
      message.status = MessageStatus.Delivered;
      await manager.getRepository(Message).save(message);
    }
  }
}
