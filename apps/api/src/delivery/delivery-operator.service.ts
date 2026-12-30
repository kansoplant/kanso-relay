import { Inject, Injectable } from '@nestjs/common';
import { DataSource, EntityManager, IsNull } from 'typeorm';
import { NotFoundError, ValidationError } from '../common/errors';
import {
  QueueEntry,
  QueueEntryStatus,
} from '../database/entities/queue-entry.entity';
import {
  DeliveryAttempt,
  DeliveryEvidenceState,
} from '../database/entities/delivery-attempt.entity';
import {
  DeliveryNode,
  DeliveryNodeStatus,
} from '../database/entities/delivery-node.entity';
import {
  DeliveryRegistration,
  DeliveryRegistrationStatus,
} from '../database/entities/delivery-registration.entity';
import { AUDIT_LOGGER, IAuditLogger } from '../ports/policy-audit.port';
import { holdAdmittedAttempts } from './delivery-attempts';
import { appendDeliveryEvent } from './delivery-events';
import { DeliveryError, assertCode } from './delivery.types';
import { assertMailboxNotFenced } from '../queue/mailbox-fence';

export interface OperatorActor {
  agentId: string;
  handle: string;
  tenantId: string;
}

/**
 * Operator surface (admin scope): revoke, reconcile and
 * redeliver (S1 §6, §9.1); provisioning/cutover live in
 * DeliveryProvisioningService.
 * §9.1). Every mutation is audited metadata-only. Revoking a node
 * or registration blocks new admission immediately and moves its
 * already-admitted attempts to in_doubt — never to requeue.
 */
@Injectable()
export class DeliveryOperatorService {
  constructor(
    private readonly dataSource: DataSource,
    @Inject(AUDIT_LOGGER) private readonly audit: IAuditLogger,
  ) {}

  async revokeRegistration(actor: OperatorActor, registrationId: string) {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(DeliveryRegistration);
      const registration = await repo.findOne({
        where: { id: registrationId },
      });
      if (!registration || registration.tenantId !== actor.tenantId) {
        throw new NotFoundError('Registration not found');
      }
      if (registration.status === DeliveryRegistrationStatus.Active) {
        registration.status = DeliveryRegistrationStatus.Revoked;
        registration.revokedAt = new Date();
        await repo.save(registration);
        await holdAdmittedAttempts(
          manager,
          registration.id,
          'registration_revoked',
        );
      }
      await this.audit.log({
        tenantId: actor.tenantId,
        actor: actor.handle,
        actorAgentId: actor.agentId,
        action: 'delivery.registration_revoke',
        targetType: 'delivery_registration',
        targetId: registrationId,
      });
      return { registrationId, status: registration.status };
    });
  }

  async revokeNode(actor: OperatorActor, nodeId: string) {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(DeliveryNode);
      const node = await repo.findOne({ where: { id: nodeId } });
      if (!node || node.tenantId !== actor.tenantId) {
        throw new NotFoundError('Node not found');
      }
      if (node.status === DeliveryNodeStatus.Active) {
        node.status = DeliveryNodeStatus.Revoked;
        node.revokedAt = new Date();
        await repo.save(node);
        const registrations = await manager
          .getRepository(DeliveryRegistration)
          .find({ where: { nodeId } });
        for (const registration of registrations) {
          if (registration.status === DeliveryRegistrationStatus.Active) {
            registration.status = DeliveryRegistrationStatus.Revoked;
            registration.revokedAt = new Date();
            await manager
              .getRepository(DeliveryRegistration)
              .save(registration);
          }
          await holdAdmittedAttempts(
            manager,
            registration.id,
            'node_revoked',
          );
        }
      }
      await this.audit.log({
        tenantId: actor.tenantId,
        actor: actor.handle,
        actorAgentId: actor.agentId,
        action: 'delivery.node_revoke',
        targetType: 'delivery_node',
        targetId: nodeId,
      });
      return { nodeId, status: node.status };
    });
  }

  /**
   * Operator exit from in_doubt (S1 §6.3) — the only manual paths:
   * dead_letter (in_doubt_unresolved) or manual redeliver with an
   * explicit duplicate-risk acknowledgement. Exact-receipt and
   * proof-of-no-submit exits go through evidence submission.
   * Also settles an accepted-but-never-acked attempt to dead_letter.
   */
  async reconcile(
    actor: OperatorActor,
    deliveryId: string,
    body: Record<string, unknown>,
  ) {
    const action = String(body.action ?? '');
    const reasonCode = assertCode(body.reasonCode, 'reasonCode');
    if (!['dead_letter', 'manual_redeliver'].includes(action)) {
      throw new ValidationError('action must be dead_letter|manual_redeliver');
    }
    if (
      action === 'manual_redeliver' &&
      body.acknowledgeDuplicateRisk !== true
    ) {
      throw new ValidationError(
        'manual_redeliver requires acknowledgeDuplicateRisk=true',
      );
    }
    return this.dataSource.transaction(async (manager) => {
      const { entry, attempt } = await this.lockHold(manager, deliveryId);
      if (entry.tenantId !== actor.tenantId) {
        throw new NotFoundError('Delivery not found');
      }
      const now = new Date();
      const fromState = attempt.evidenceState;
      attempt.outcomeCode =
        action === 'dead_letter' ? 'in_doubt_unresolved' : 'manual_redeliver';
      attempt.outcomeAt = now;
      attempt.closedAt = now;
      attempt.version += 1;
      await manager.getRepository(DeliveryAttempt).save(attempt);
      if (action === 'dead_letter') {
        await manager.query(
          `UPDATE queue_entries
              SET status = 'dead_letter', batch_id = NULL,
                  claimed_by = NULL, claimed_at = NULL,
                  leased_until = NULL, next_retry_at = NULL,
                  updated_at = $1
            WHERE id = $2 AND status IN ('claimed', 'pending')`,
          [now, deliveryId],
        );
      } else {
        await manager.query(
          `UPDATE queue_entries
              SET status = 'pending', batch_id = NULL,
                  claimed_by = NULL, claimed_at = NULL,
                  leased_until = NULL, next_retry_at = $1,
                  attempt_count = 0, renewal_count = 0, updated_at = $1
            WHERE id = $2 AND status IN ('claimed', 'pending')`,
          [now, deliveryId],
        );
      }
      await appendDeliveryEvent(manager, attempt, {
        eventKind: `operator_${action}`,
        fromState,
        toState: fromState,
        actorKind: 'operator',
        actorId: actor.agentId,
        detailCode: reasonCode,
        serverReceivedAt: now,
      });
      await this.audit.log({
        tenantId: actor.tenantId,
        actor: actor.handle,
        actorAgentId: actor.agentId,
        action: `delivery.reconcile_${action}`,
        targetType: 'queue_entry',
        targetId: deliveryId,
        metadata: { attemptId: attempt.id, reasonCode },
      });
      return { deliveryId, attemptId: attempt.id, action, reasonCode };
    });
  }

  /**
   * Redeliver a dead-lettered delivery (S1 §6.4): the queue entry
   * returns to pending and the next claim creates a new attempt
   * linked to the same delivery/message; attempt history is kept.
   * Blocked while any in_doubt attempt is unresolved.
   */
  async redeliver(
    actor: OperatorActor,
    deliveryId: string,
    body: Record<string, unknown>,
  ) {
    const reasonCode = assertCode(body.reasonCode, 'reasonCode');
    return this.dataSource.transaction(async (manager) => {
      const entry = await manager
        .getRepository(QueueEntry)
        .createQueryBuilder('q')
        .setLock('pessimistic_write')
        .where('q.id = :deliveryId', { deliveryId })
        .getOne();
      if (!entry || entry.tenantId !== actor.tenantId) {
        throw new NotFoundError('Delivery not found');
      }
      const hold = await manager
        .getRepository(DeliveryAttempt)
        .findOne({
          where: {
            deliveryId,
            evidenceState: DeliveryEvidenceState.InDoubt,
            closedAt: IsNull(),
          },
        });
      if (hold) {
        throw new DeliveryError(
          'in_doubt_hold',
          'Redeliver blocked by unresolved in_doubt attempt',
        );
      }
      // Mailbox fence (ADR-0044): dead-letter did not block fence
      // acquire, so resurrecting it under an active fence would
      // break the recipient's empty-mailbox proof.
      await assertMailboxNotFenced(manager, entry.tenantId, entry.recipientAgentId);
      if (entry.status !== QueueEntryStatus.DeadLetter) {
        throw new DeliveryError(
          'admission_conflict',
          'Only a dead-lettered delivery can be redelivered',
          { queueState: entry.status },
        );
      }
      const now = new Date();
      await manager.query(
        `UPDATE queue_entries
            SET status = 'pending', batch_id = NULL, claimed_by = NULL,
                claimed_at = NULL, leased_until = NULL,
                next_retry_at = $1, attempt_count = 0,
                renewal_count = 0, updated_at = $1
          WHERE id = $2 AND status = 'dead_letter'`,
        [now, deliveryId],
      );
      const latest = await manager
        .getRepository(DeliveryAttempt)
        .findOne({ where: { deliveryId }, order: { attemptNo: 'DESC' } });
      if (latest) {
        await appendDeliveryEvent(manager, latest, {
          eventKind: 'operator_redeliver',
          fromState: latest.evidenceState,
          toState: latest.evidenceState,
          actorKind: 'operator',
          actorId: actor.agentId,
          detailCode: reasonCode,
          serverReceivedAt: now,
        });
      }
      await this.audit.log({
        tenantId: actor.tenantId,
        actor: actor.handle,
        actorAgentId: actor.agentId,
        action: 'delivery.redeliver',
        targetType: 'queue_entry',
        targetId: deliveryId,
        metadata: { reasonCode },
      });
      return { deliveryId, queueState: 'pending', reasonCode };
    });
  }

  private async lockHold(
    manager: EntityManager,
    deliveryId: string,
  ): Promise<{ entry: QueueEntry; attempt: DeliveryAttempt }> {
    const entry = await manager
      .getRepository(QueueEntry)
      .createQueryBuilder('q')
      .setLock('pessimistic_write')
      .where('q.id = :deliveryId', { deliveryId })
      .getOne();
    const attempt = await manager
      .getRepository(DeliveryAttempt)
      .createQueryBuilder('a')
      .setLock('pessimistic_write')
      .where('a.delivery_id = :deliveryId', { deliveryId })
      .andWhere(
        "a.evidence_state IN ('in_doubt', 'accepted_to_session')",
      )
      .andWhere(
        "(a.evidence_state = 'accepted_to_session' OR a.closed_at IS NULL)",
      )
      .orderBy('a.attempt_no', 'DESC')
      .getOne();
    if (!entry || !attempt) {
      throw new DeliveryError(
        'admission_conflict',
        'Delivery has no in_doubt/accepted attempt to reconcile',
      );
    }
    if (
      attempt.evidenceState === DeliveryEvidenceState.AcceptedToSession &&
      entry.status === QueueEntryStatus.Acked
    ) {
      throw new DeliveryError('terminal_delivery', 'Delivery already acked');
    }
    return { entry, attempt };
  }

}
