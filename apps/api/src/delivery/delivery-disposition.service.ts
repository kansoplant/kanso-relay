import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { NotFoundError } from '../common/errors';
import {
  QueueEntry,
  QueueEntryStatus,
} from '../database/entities/queue-entry.entity';
import { DeliveryAttempt, DeliveryEvidenceState } from '../database/entities/delivery-attempt.entity';
import { DeliveryEvidenceEvent } from '../database/entities/delivery-evidence-event.entity';
import { DeliveryRegistration } from '../database/entities/delivery-registration.entity';
import { queueBackoffSeconds } from '../queue/queue.types';
import {
  CONFIRM_QUEUE_EFFECT,
  ConfirmDisposition,
  ConfirmRequest,
  DeferRequest,
  DispositionBinding,
  OutstandingCheckRequest,
  commandIdFor,
  dispositionPayloadHash,
} from './delivery-disposition.types';
import { appendDeliveryEvent } from './delivery-events';
import { outstandingCheck } from './delivery-outstanding';
import { lockDeliveryAttempt } from './delivery-lock';
import { AuthenticatedNode, DeliveryError } from './delivery.types';

/**
 * Canonical disposition service (ADR-0046, G1/G2/G3): defer,
 * disposition-confirm and outstanding-check share binding
 * validation, replay lookup and the release transition. Every
 * mutation locks queue entry then attempt (canonical order),
 * validates the exact derived command identity, refuses when
 * conclusive evidence exists (confirm/defer never override
 * evidence), and records the disposition once on the attempt plus
 * an append-only event whose (attempt_id, evidence_id) uniqueness
 * is the idempotency record: response-loss replay of the identical
 * body returns the original result, same identity with a different
 * body conflicts, and the retry budget is restored at most once.
 * Nothing here ACKs or injects. Outstanding enumeration lives in
 * delivery-outstanding.ts (ES-21 split).
 */
@Injectable()
export class DeliveryDispositionService {
  constructor(private readonly dataSource: DataSource) {}

  async defer(
    node: AuthenticatedNode,
    deliveryId: string,
    attemptId: string,
    req: DeferRequest,
  ) {
    const evidenceId = `${req.commandId}:defer`;
    const payloadHash = dispositionPayloadHash([
      'defer', req.commandId, req.registrationId, req.claimLeaseId,
      req.reason, req.notBeforeMs, req.proofOutcome, req.reasonCode,
    ]);
    return this.apply(node, deliveryId, attemptId, req, {
      disposition: 'deferred',
      reasonCode: req.reasonCode,
      evidenceId,
      payloadHash,
      restoreAttemptCount: true,
      nextRetryDelayMs: req.notBeforeMs,
    });
  }
  async confirm(
    node: AuthenticatedNode,
    deliveryId: string,
    attemptId: string,
    req: ConfirmRequest,
  ) {
    const evidenceId = `${req.commandId}:confirm:${req.disposition}`;
    const payloadHash = dispositionPayloadHash([
      'confirm', req.commandId, req.registrationId, req.claimLeaseId,
      req.disposition, req.reasonCode,
    ]);
    return this.apply(node, deliveryId, attemptId, req, {
      disposition: req.disposition,
      reasonCode: req.reasonCode,
      evidenceId,
      payloadHash,
      restoreAttemptCount: req.disposition === 'deferred',
      nextRetryDelayMs: req.disposition === 'deferred' ? 0 : null,
    });
  }
  private async apply(
    node: AuthenticatedNode,
    deliveryId: string,
    attemptId: string,
    req: DispositionBinding,
    plan: {
      disposition: ConfirmDisposition;
      reasonCode: string;
      evidenceId: string;
      payloadHash: string;
      restoreAttemptCount: boolean;
      /** null = standard retry backoff from the burned attempt. */
      nextRetryDelayMs: number | null;
    },
  ) {
    return this.dataSource.transaction(async (manager) => {
      const { entry, attempt } = await lockDeliveryAttempt(
        manager, deliveryId, attemptId,
      );
      if (attempt.tenantId !== node.tenantId) {
        throw new NotFoundError('Delivery attempt not found');
      }
      await this.assertBinding(manager, node, attempt, req);
      const replay = await this.replay(
        manager, attempt, req, plan,
      );
      if (replay) return replay;
      await this.assertDispositionable(manager, entry, attempt, req, plan);
      const now = new Date();
      const queueState = CONFIRM_QUEUE_EFFECT[plan.disposition];
      let nextRetryAt: Date | null = null;
      if (queueState === 'pending') {
        const delayMs = plan.nextRetryDelayMs ??
          queueBackoffSeconds(entry.attemptCount) * 1000;
        nextRetryAt = new Date(now.getTime() + delayMs);
        await this.release(manager, entry, attempt, plan, nextRetryAt, now);
      }
      attempt.disposition = plan.disposition;
      attempt.dispositionReasonCode = plan.reasonCode;
      attempt.dispositionAt = now;
      attempt.dispositionNextRetryAt = nextRetryAt;
      attempt.dispositionAttemptCountRestored =
        queueState === 'pending' && plan.restoreAttemptCount;
      attempt.outcomeCode = plan.reasonCode;
      attempt.outcomeAt = now;
      if (queueState === 'pending') attempt.closedAt = now;
      attempt.version += 1;
      await manager.getRepository(DeliveryAttempt).save(attempt);
      await appendDeliveryEvent(manager, attempt, {
        eventKind: `disposition_${plan.disposition}`,
        fromState: attempt.evidenceState,
        toState: attempt.evidenceState,
        actorKind: 'node',
        actorId: node.nodeId,
        nodeId: node.nodeId,
        commandId: req.commandId,
        evidenceId: plan.evidenceId,
        evidencePayloadHash: plan.payloadHash,
        detailCode: plan.reasonCode,
        serverReceivedAt: now,
      });
      return this.result(attempt, req, plan.disposition, false);
    });
  }
  /** Exact binding: registration, lease, derived command, node. */
  private async assertBinding(
    manager: EntityManager,
    node: AuthenticatedNode,
    attempt: DeliveryAttempt,
    req: DispositionBinding,
  ): Promise<DeliveryRegistration> {
    const derived = commandIdFor(attempt.registrationId, attempt.id);
    const mismatches: string[] = [];
    if (req.registrationId !== attempt.registrationId) {
      mismatches.push('registration');
    }
    if (req.claimLeaseId !== attempt.leaseId) mismatches.push('lease');
    if (req.commandId !== derived) mismatches.push('command');
    if (attempt.commandId && attempt.commandId !== req.commandId) {
      mismatches.push('command');
    }
    if (attempt.nodeId && attempt.nodeId !== node.nodeId) {
      mismatches.push('node');
    }
    const registration = await manager
      .getRepository(DeliveryRegistration)
      .findOne({ where: { id: attempt.registrationId } });
    if (
      !registration ||
      registration.nodeId !== node.nodeId ||
      registration.tenantId !== node.tenantId ||
      registration.recipientAgentId !== attempt.recipientAgentId
    ) {
      mismatches.push('registrationOwner');
    }
    if (mismatches.length > 0) {
      throw new DeliveryError(
        'binding_mismatch',
        'Disposition does not exactly match the attempt binding',
        { mismatches: [...new Set(mismatches)] },
      );
    }
    return registration as DeliveryRegistration;
  }
  private async replay(
    manager: EntityManager,
    attempt: DeliveryAttempt,
    req: DispositionBinding,
    plan: { disposition: ConfirmDisposition; evidenceId: string; payloadHash: string },
  ) {
    const existing = await manager
      .getRepository(DeliveryEvidenceEvent)
      .findOne({
        where: { attemptId: attempt.id, evidenceId: plan.evidenceId },
      });
    if (existing) {
      if (existing.evidencePayloadHash !== plan.payloadHash) {
        throw new DeliveryError(
          'disposition_conflict',
          'Disposition identity already recorded with a different body',
        );
      }
      return this.result(attempt, req, plan.disposition, true);
    }
    if (attempt.disposition) {
      // Cross-endpoint replay of the same canonical disposition
      // (defer vs confirm:deferred) returns the recorded result;
      // a different disposition can never replace it.
      if (attempt.disposition === plan.disposition) {
        return this.result(attempt, req, plan.disposition, true);
      }
      throw new DeliveryError(
        'disposition_conflict',
        'Attempt already has a different canonical disposition',
        { disposition: attempt.disposition },
      );
    }
    return null;
  }
  private async assertDispositionable(
    manager: EntityManager,
    entry: QueueEntry,
    attempt: DeliveryAttempt,
    req: DispositionBinding,
    plan: { disposition: ConfirmDisposition },
  ): Promise<void> {
    const conclusive = await manager
      .getRepository(DeliveryEvidenceEvent)
      .createQueryBuilder('e')
      .where('e.attempt_id = :attemptId', { attemptId: attempt.id })
      .andWhere('e.evidence_id IS NOT NULL')
      .andWhere(
        "e.event_kind IN ('accepted_to_session', " +
          "'refused_before_inject', 'failed_definite', " +
          "'in_doubt_report', 'reconcile_fact')",
      )
      .getCount();
    const state = attempt.evidenceState;
    if (
      conclusive > 0 ||
      state === DeliveryEvidenceState.AcceptedToSession ||
      state === DeliveryEvidenceState.RefusedBeforeInject ||
      state === DeliveryEvidenceState.FailedDefinite
    ) {
      throw new DeliveryError(
        'disposition_conflict',
        'Conclusive evidence already recorded; disposition never ' +
          'overrides evidence',
        { evidenceState: state },
      );
    }
    if (state === DeliveryEvidenceState.InDoubt) {
      throw new DeliveryError(
        'in_doubt_hold',
        'Attempt is in_doubt; reconcile evidence, do not disposition',
      );
    }
    if (plan.disposition === 'denied' && attempt.admissionId) {
      throw new DeliveryError(
        'disposition_conflict',
        'Denied confirm requires no admission grant for this attempt',
      );
    }
    if (attempt.closedAt) {
      throw new DeliveryError(
        'disposition_conflict',
        'Attempt is already closed',
      );
    }
    if (
      entry.status !== QueueEntryStatus.Claimed ||
      entry.batchId !== req.claimLeaseId
    ) {
      throw new DeliveryError(
        'disposition_conflict',
        'Delivery is not claimed under this attempt lease',
        { queueState: entry.status },
      );
    }
    // Denied confirm records only (no queue effect), so it may land
    // after lease expiry while the entry is still claimed; a
    // release must land inside the live lease or it races requeue.
    if (
      plan.disposition !== 'denied' &&
      (!entry.leasedUntil || entry.leasedUntil <= new Date())
    ) {
      throw new DeliveryError(
        'lease_expired',
        'Claim lease has expired; disposition must land inside it',
      );
    }
  }
  private async release(
    manager: EntityManager,
    entry: QueueEntry,
    attempt: DeliveryAttempt,
    plan: { restoreAttemptCount: boolean },
    nextRetryAt: Date,
    now: Date,
  ): Promise<void> {
    const [updated]: [{ id: string }[], number] = await manager.query(
      `UPDATE queue_entries
          SET status = 'pending', batch_id = NULL, claimed_by = NULL,
              claimed_at = NULL, leased_until = NULL, renewal_count = 0,
              attempt_count = CASE WHEN $3
                THEN GREATEST(attempt_count - 1, 0) ELSE attempt_count END,
              next_retry_at = $1, updated_at = $2
        WHERE id = $4 AND status = 'claimed' AND batch_id = $5
        RETURNING id`,
      [nextRetryAt, now, plan.restoreAttemptCount, entry.id, attempt.leaseId],
    );
    if (updated.length === 0) {
      throw new DeliveryError(
        'disposition_conflict',
        'Queue entry moved under the disposition; hold and reconcile',
      );
    }
  }
  private result(
    attempt: DeliveryAttempt,
    req: DispositionBinding,
    disposition: ConfirmDisposition,
    idempotentReplay: boolean,
  ) {
    return {
      deliveryId: attempt.deliveryId,
      attemptId: attempt.id,
      commandId: commandIdFor(attempt.registrationId, attempt.id),
      registrationId: attempt.registrationId,
      claimLeaseId: req.claimLeaseId,
      disposition,
      queueState: CONFIRM_QUEUE_EFFECT[disposition],
      attemptCountRestored: attempt.dispositionAttemptCountRestored,
      nextRetryAt: attempt.dispositionNextRetryAt?.toISOString() ?? null,
      idempotentReplay,
    };
  }
  outstandingCheck(node: AuthenticatedNode, req: OutstandingCheckRequest) {
    return outstandingCheck(this.dataSource, node, req);
  }

}
