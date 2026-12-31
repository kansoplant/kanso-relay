import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { NotFoundError } from '../common/errors';
import { Message } from '../database/entities/message.entity';
import { QueueEntry, QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { DeliveryAttempt, DeliveryEvidenceState } from '../database/entities/delivery-attempt.entity';
import {
  DeliveryRegistration,
  DeliveryRegistrationStatus,
  DeliveryRouteMode,
  DeliveryRouteOwnership,
} from '../database/entities/delivery-registration.entity';
import { appendDeliveryEvent } from './delivery-events';
import { loadInjectPermission, toAdmissionGrant } from './delivery-inject-permission';
import { applyJournalAnchor, lockRegistration } from './delivery-journal-anchor';
import { lockDeliveryAttempt } from './delivery-lock';
import {
  AdmissionGrant, AdmissionRequest, AuthenticatedNode, DeliveryError,
} from './delivery.types';

/**
 * Admission CAS (S1 §4): the server is the only enforcement point
 * that may grant inject rights. One transaction locks the queue
 * entry then the attempt, re-checks every binding condition, and
 * performs a conditional UPDATE (state + version) so concurrent
 * daemon/watcher/node requests produce at most one grant; the
 * partial unique indexes are the data-level backstop. Retry with
 * the same command_id is response-lost safe only while the live
 * inject permission still holds (lease/revoke/epoch/generation
 * re-checked at replay/lookup); once it is gone, the historical
 * grant is for evidence reconciliation only — never standing
 * permission to inject. A different command after grant conflicts.
 * A presented journal anchor is validated/advanced in the grant
 * transaction (G3); grant binding carries G5 provenance hashes.
 */
@Injectable()
export class DeliveryAdmissionService {
  constructor(private readonly dataSource: DataSource) {}

  async requestAdmission(
    node: AuthenticatedNode,
    deliveryId: string,
    attemptId: string,
    req: AdmissionRequest,
  ): Promise<AdmissionGrant> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const { entry, attempt } = await lockDeliveryAttempt(
          manager,
          deliveryId,
          attemptId,
        );
        if (attempt.tenantId !== node.tenantId) {
          throw new NotFoundError('Delivery attempt not found');
        }
        if (attempt.commandId) {
          return this.replayOrConflict(manager, node, entry, attempt, req);
        }
        const registration = await this.assertGrantable(manager, node, entry, attempt, req);
        const admissionId = randomUUID();
        const now = new Date();
        const [updated]: [{ id: string }[], number] = await manager.query(
          `UPDATE delivery_attempts
              SET evidence_state = 'admitted', admission_id = $1,
                  admitted_at = $2, command_id = $3, node_id = $4,
                  version = version + 1, updated_at = $2
            WHERE id = $5 AND evidence_state = 'not_admitted'
              AND closed_at IS NULL AND version = $6
            RETURNING id`,
          [admissionId, now, req.commandId, node.nodeId, attempt.id, attempt.version],
        );
        if (updated.length === 0) {
          throw new DeliveryError(
            'admission_conflict',
            'Attempt already has a delivery owner',
          );
        }
        attempt.evidenceState = DeliveryEvidenceState.Admitted;
        attempt.admissionId = admissionId;
        attempt.admittedAt = now;
        attempt.commandId = req.commandId;
        attempt.nodeId = node.nodeId;
        attempt.version += 1;
        await appendDeliveryEvent(manager, attempt, {
          eventKind: 'admission_granted',
          fromState: DeliveryEvidenceState.NotAdmitted,
          toState: DeliveryEvidenceState.Admitted,
          actorKind: 'node',
          actorId: node.nodeId,
          serverReceivedAt: now,
        });
        if (req.journalAnchor) {
          const locked = await lockRegistration(manager, attempt.registrationId);
          if (locked) await applyJournalAnchor(manager, locked, req.journalAnchor, now);
        }
        const permission = await loadInjectPermission(manager, entry, attempt, now);
        return toAdmissionGrant(attempt, false, permission, registration);
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw new DeliveryError(
          'admission_conflict',
          'Command or delivery already has a delivery owner',
        );
      }
      throw err;
    }
  }
  /** Response-lost lookup: owning node only, historical grant +
   * inject permission evaluated now (revoked node is guard-denied). */
  async lookupAdmission(
    node: AuthenticatedNode,
    deliveryId: string,
    attemptId: string,
    commandId: string,
  ): Promise<AdmissionGrant> {
    // Read-only snapshot: historical grant + permission from one
    // consistent view, without taking writer locks on a GET.
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      const entry = await manager
        .getRepository(QueueEntry)
        .findOne({ where: { id: deliveryId } });
      const attempt = await manager
        .getRepository(DeliveryAttempt)
        .findOne({ where: { id: attemptId, deliveryId } });
      if (
        !entry ||
        !attempt ||
        attempt.tenantId !== node.tenantId ||
        attempt.nodeId !== node.nodeId ||
        attempt.commandId !== commandId ||
        !attempt.admissionId
      ) {
        throw new NotFoundError('Admission grant not found');
      }
      const permission = await loadInjectPermission(manager, entry, attempt);
      const registration = await manager
        .getRepository(DeliveryRegistration)
        .findOne({ where: { id: attempt.registrationId } });
      return toAdmissionGrant(attempt, true, permission, registration);
    });
  }
  private async replayOrConflict(
    manager: EntityManager,
    node: AuthenticatedNode,
    entry: QueueEntry,
    attempt: DeliveryAttempt,
    req: AdmissionRequest,
  ): Promise<AdmissionGrant> {
    if (attempt.commandId !== req.commandId) {
      throw new DeliveryError(
        attempt.evidenceState === DeliveryEvidenceState.InDoubt
          ? 'in_doubt_hold'
          : 'admission_conflict',
        'Attempt already granted to another command; do not inject',
        { evidenceState: attempt.evidenceState },
      );
    }
    const bindingMatches =
      attempt.nodeId === node.nodeId &&
      attempt.registrationId === req.registrationId &&
      Number(attempt.sessionGeneration) === req.sessionGeneration &&
      Number(attempt.routeEpoch) === req.routeEpoch &&
      attempt.leaseId === req.leaseId &&
      attempt.payloadDigest === req.payloadDigest &&
      attempt.capabilityVersion === req.capabilityVersion;
    if (!bindingMatches) {
      throw new DeliveryError(
        'binding_mismatch',
        'Retry binding does not match the granted owner binding',
      );
    }
    const registration = req.journalAnchor
      ? await lockRegistration(manager, attempt.registrationId)
      : await manager
          .getRepository(DeliveryRegistration)
          .findOne({ where: { id: attempt.registrationId } });
    if (req.journalAnchor && registration) {
      await applyJournalAnchor(manager, registration, req.journalAnchor);
    }
    const permission = await loadInjectPermission(manager, entry, attempt);
    if (!permission.allowed) {
      // Fail closed; historical grant rides in details for reconcile.
      throw new DeliveryError(
        permission.denialCode ?? 'admission_conflict',
        'Historical grant no longer carries inject permission; ' +
          'do not inject, reconcile evidence for this attempt',
        {
          evidenceState: attempt.evidenceState,
          injectPermission: permission,
          historicalGrant: toAdmissionGrant(attempt, true, permission, registration),
        },
      );
    }
    return toAdmissionGrant(attempt, true, permission, registration);
  }
  private async assertGrantable(
    manager: EntityManager,
    node: AuthenticatedNode,
    entry: QueueEntry,
    attempt: DeliveryAttempt,
    req: AdmissionRequest,
  ): Promise<DeliveryRegistration> {
    const now = new Date();
    if (attempt.closedAt || attempt.evidenceState !== DeliveryEvidenceState.NotAdmitted) {
      throw new DeliveryError(
        'admission_conflict',
        'Attempt is no longer admissible',
        { evidenceState: attempt.evidenceState },
      );
    }
    const hold = await manager
      .getRepository(DeliveryAttempt)
      .createQueryBuilder('a')
      .where('a.delivery_id = :deliveryId', { deliveryId: attempt.deliveryId })
      .andWhere('a.id <> :id', { id: attempt.id })
      .andWhere("a.evidence_state IN ('admitted', 'in_doubt')")
      .andWhere('a.closed_at IS NULL')
      .getOne();
    if (hold) {
      throw new DeliveryError(
        hold.evidenceState === DeliveryEvidenceState.InDoubt
          ? 'in_doubt_hold'
          : 'admission_conflict',
        'Delivery already has an admitted/in_doubt attempt',
      );
    }
    const commandOwner = await manager
      .getRepository(DeliveryAttempt)
      .findOne({ where: { commandId: req.commandId } });
    if (commandOwner) {
      throw new DeliveryError(
        'admission_conflict',
        'command_id already bound to another attempt',
      );
    }
    if (
      entry.status === QueueEntryStatus.Acked ||
      entry.status === QueueEntryStatus.DeadLetter
    ) {
      throw new DeliveryError('terminal_delivery', 'Delivery is terminal');
    }
    if (entry.status !== QueueEntryStatus.Claimed || entry.batchId !== attempt.leaseId) {
      throw new DeliveryError(
        'admission_conflict',
        'Delivery is not claimed under this attempt lease',
      );
    }
    if (!entry.leasedUntil || entry.leasedUntil <= now) {
      throw new DeliveryError('lease_expired', 'Claim lease has expired');
    }
    const message = await manager
      .getRepository(Message)
      .findOne({ where: { id: attempt.messageId } });
    if (
      !message ||
      message.status === 'expired' ||
      message.status === 'dead_letter' ||
      (message.expiresAt && message.expiresAt <= now)
    ) {
      throw new DeliveryError('terminal_delivery', 'Message is expired');
    }
    const disposition: { id: string }[] = await manager.query(
      `SELECT id FROM message_dispositions
        WHERE message_id = $1 AND recipient_agent_id = $2`,
      [attempt.messageId, attempt.recipientAgentId],
    );
    if (disposition.length > 0) {
      throw new DeliveryError(
        'admission_conflict',
        'Message is held/quarantined and must not be injected',
        { detailCode: 'held_quarantined' },
      );
    }
    if (req.capabilityVersion !== attempt.capabilityVersion) {
      throw new DeliveryError(
        'capability_mismatch',
        'Attempt capability version does not match; no legacy downgrade',
      );
    }
    if (
      req.registrationId !== attempt.registrationId ||
      req.leaseId !== attempt.leaseId ||
      req.payloadDigest !== attempt.payloadDigest
    ) {
      throw new DeliveryError(
        'binding_mismatch',
        'Registration, lease or payload digest does not match attempt',
      );
    }
    if (req.routeEpoch !== Number(attempt.routeEpoch)) {
      throw new DeliveryError('stale_epoch', 'Route epoch is stale');
    }
    if (req.sessionGeneration !== Number(attempt.sessionGeneration)) {
      throw new DeliveryError(
        'stale_generation',
        'Session generation is stale',
      );
    }
    const route = await manager
      .getRepository(DeliveryRouteOwnership)
      .findOne({ where: { recipientAgentId: attempt.recipientAgentId } });
    if (
      !route ||
      route.routeMode !== DeliveryRouteMode.AdmissionRequired ||
      route.registrationId !== attempt.registrationId
    ) {
      throw new DeliveryError(
        'admission_conflict',
        'Recipient route no longer points at this registration',
      );
    }
    if (Number(route.routeEpoch) !== Number(attempt.routeEpoch)) {
      throw new DeliveryError('stale_epoch', 'Route epoch has moved on');
    }
    const registration = await manager
      .getRepository(DeliveryRegistration)
      .findOne({ where: { id: attempt.registrationId } });
    if (
      !registration ||
      registration.status !== DeliveryRegistrationStatus.Active
    ) {
      throw new DeliveryError(
        'registration_revoked',
        'Registration is not active',
      );
    }
    if (
      registration.nodeId !== node.nodeId ||
      registration.recipientAgentId !== attempt.recipientAgentId ||
      registration.tenantId !== node.tenantId
    ) {
      throw new DeliveryError(
        'binding_mismatch',
        'Registration does not belong to this node/recipient',
      );
    }
    if (
      Number(registration.sessionGeneration) !==
      Number(attempt.sessionGeneration)
    ) {
      throw new DeliveryError(
        'stale_generation',
        'Session generation has been superseded',
      );
    }
    return registration;
  }
}
