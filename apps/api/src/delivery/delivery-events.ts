import { EntityManager } from 'typeorm';
import { DeliveryAttempt } from '../database/entities/delivery-attempt.entity';
import { DeliveryEvidenceEvent } from '../database/entities/delivery-evidence-event.entity';

/**
 * Append-only evidence event writer. Callers invoke it inside the
 * same transaction as the projection update on `delivery_attempts`
 * (S1 §8.2) so state and ledger commit or roll back together.
 * Metadata only: hashes and classification codes, never content.
 */
export interface DeliveryEventInput {
  eventKind: string;
  fromState?: string | null;
  toState?: string | null;
  actorKind: 'node' | 'operator' | 'system';
  actorId?: string | null;
  /** Overrides for disposition events on a not-yet-admitted attempt
   * (attempt node/command are still null there). */
  nodeId?: string | null;
  commandId?: string | null;
  evidenceId?: string | null;
  evidencePayloadHash?: string | null;
  providerKind?: string | null;
  providerSessionRefHash?: string | null;
  providerThreadRefHash?: string | null;
  accountHomeIdentityHash?: string | null;
  detailCode?: string | null;
  observedAt?: Date | null;
  serverReceivedAt?: Date;
}

export async function appendDeliveryEvent(
  manager: EntityManager,
  attempt: DeliveryAttempt,
  input: DeliveryEventInput,
): Promise<DeliveryEvidenceEvent> {
  const repo = manager.getRepository(DeliveryEvidenceEvent);
  return repo.save(
    repo.create({
      tenantId: attempt.tenantId,
      deliveryId: attempt.deliveryId,
      attemptId: attempt.id,
      recipientAgentId: attempt.recipientAgentId,
      evidenceId: input.evidenceId ?? null,
      eventKind: input.eventKind,
      fromState: input.fromState ?? null,
      toState: input.toState ?? null,
      actorKind: input.actorKind,
      actorId: input.actorId ?? null,
      nodeId: input.nodeId ?? attempt.nodeId,
      registrationId: attempt.registrationId,
      sessionGeneration: attempt.sessionGeneration,
      routeEpoch: attempt.routeEpoch,
      commandId: input.commandId ?? attempt.commandId,
      admissionId: attempt.admissionId,
      payloadDigest: attempt.payloadDigest,
      evidencePayloadHash: input.evidencePayloadHash ?? null,
      providerKind: input.providerKind ?? null,
      providerSessionRefHash: input.providerSessionRefHash ?? null,
      providerThreadRefHash: input.providerThreadRefHash ?? null,
      accountHomeIdentityHash: input.accountHomeIdentityHash ?? null,
      detailCode: input.detailCode ?? null,
      observedAt: input.observedAt ?? null,
      serverReceivedAt: input.serverReceivedAt ?? new Date(),
    }),
  );
}
