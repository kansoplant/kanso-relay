import { DataSource, IsNull } from 'typeorm';
import { NotFoundError } from '../common/errors';
import { MessageDispositionRecord } from '../database/entities/message-disposition.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import {
  DeliveryAttempt,
  DeliveryEvidenceState,
} from '../database/entities/delivery-attempt.entity';
import {
  DeliveryRouteMode,
  DeliveryRouteOwnership,
} from '../database/entities/delivery-registration.entity';

/**
 * Redacted read model (S1 §8.4): three independent axes — queue
 * lifecycle, delivery evidence, disposition facts. A delivery with
 * no attempt rows is `unknown_legacy`; evidence is never backfilled
 * or inferred from ACK. No payload, session ref, path or token is
 * ever projected.
 */
export interface DeliveryStatusView {
  deliveryId: string;
  messageId: string;
  recipientAgentId: string;
  queueState: string;
  /** Claim batch (= lease id) retained after ACK, so an ack-status
   * lookup can prove completion for the exact batch (G4). */
  batchId: string | null;
  ackedAt: string | null;
  evidenceState: string;
  /** Latest attempt evidence state, or unknown_legacy (G4 alias). */
  attemptEvidenceState: string;
  routeMode: string;
  routeEpoch: number;
  disposition: string | null;
  hold: {
    attemptId: string;
    since: string;
    ageSeconds: number;
    reasonCode: string | null;
  } | null;
  attempts: {
    attemptId: string;
    attemptNo: number;
    evidenceState: string;
    capabilityVersion: number;
    routeEpoch: number;
    sessionGeneration: number;
    admittedAt: string | null;
    outcomeCode: string | null;
    outcomeAt: string | null;
    closedAt: string | null;
    disposition: string | null;
  }[];
}

export async function getDeliveryStatus(
  dataSource: DataSource,
  deliveryId: string,
  scope: { tenantId: string; recipientAgentId?: string },
): Promise<DeliveryStatusView> {
  const entry = await dataSource
    .getRepository(QueueEntry)
    .findOne({ where: { id: deliveryId } });
  if (
    !entry ||
    entry.tenantId !== scope.tenantId ||
    (scope.recipientAgentId &&
      entry.recipientAgentId !== scope.recipientAgentId)
  ) {
    throw new NotFoundError('Delivery not found');
  }
  const attempts = await dataSource.getRepository(DeliveryAttempt).find({
    where: { deliveryId },
    order: { attemptNo: 'ASC' },
  });
  const route = await dataSource
    .getRepository(DeliveryRouteOwnership)
    .findOne({ where: { recipientAgentId: entry.recipientAgentId } });
  const disposition = await dataSource
    .getRepository(MessageDispositionRecord)
    .findOne({
      where: {
        messageId: entry.messageId,
        recipientAgentId: entry.recipientAgentId,
      },
    });
  const latest = attempts[attempts.length - 1];
  const holdAttempt = attempts.find(
    (a) => a.evidenceState === DeliveryEvidenceState.InDoubt && !a.closedAt,
  );
  return {
    deliveryId: entry.id,
    messageId: entry.messageId,
    recipientAgentId: entry.recipientAgentId,
    queueState: entry.status,
    batchId: entry.batchId,
    ackedAt: entry.ackedAt?.toISOString() ?? null,
    evidenceState: latest ? latest.evidenceState : 'unknown_legacy',
    attemptEvidenceState: latest
      ? latest.evidenceState
      : 'unknown_legacy',
    routeMode: route?.routeMode ?? DeliveryRouteMode.Legacy,
    routeEpoch: route ? Number(route.routeEpoch) : 0,
    disposition: disposition?.disposition ?? null,
    hold: holdAttempt
      ? {
          attemptId: holdAttempt.id,
          since: (holdAttempt.outcomeAt ?? holdAttempt.admittedAt ?? holdAttempt.createdAt).toISOString(),
          ageSeconds: Math.max(
            0,
            Math.floor(
              (Date.now() -
                (holdAttempt.outcomeAt ?? holdAttempt.createdAt).getTime()) /
                1000,
            ),
          ),
          reasonCode: holdAttempt.outcomeCode,
        }
      : null,
    attempts: attempts.map((a) => ({
      attemptId: a.id,
      attemptNo: a.attemptNo,
      evidenceState: a.evidenceState,
      capabilityVersion: a.capabilityVersion,
      routeEpoch: Number(a.routeEpoch),
      sessionGeneration: Number(a.sessionGeneration),
      admittedAt: a.admittedAt?.toISOString() ?? null,
      outcomeCode: a.outcomeCode,
      outcomeAt: a.outcomeAt?.toISOString() ?? null,
      closedAt: a.closedAt?.toISOString() ?? null,
      disposition: a.disposition,
    })),
  };
}

export interface DeliveryHoldView {
  deliveryId: string;
  messageId: string;
  recipientAgentId: string;
  attemptId: string;
  attemptNo: number;
  routeEpoch: number;
  sessionGeneration: number;
  admittedAt: string | null;
  holdSince: string;
  ageSeconds: number;
  reasonCode: string | null;
  nextAction: string;
}

export async function listDeliveryHolds(
  dataSource: DataSource,
  tenantId: string,
  limit: number,
): Promise<DeliveryHoldView[]> {
  const attempts = await dataSource.getRepository(DeliveryAttempt).find({
    where: {
      tenantId,
      evidenceState: DeliveryEvidenceState.InDoubt,
      closedAt: IsNull(),
    },
    order: { outcomeAt: 'ASC' },
    take: Math.min(Math.max(limit, 1), 200),
  });
  return attempts.map((a) => {
    const since = a.outcomeAt ?? a.admittedAt ?? a.createdAt;
    return {
      deliveryId: a.deliveryId,
      messageId: a.messageId,
      recipientAgentId: a.recipientAgentId,
      attemptId: a.id,
      attemptNo: a.attemptNo,
      routeEpoch: Number(a.routeEpoch),
      sessionGeneration: Number(a.sessionGeneration),
      admittedAt: a.admittedAt?.toISOString() ?? null,
      holdSince: since.toISOString(),
      ageSeconds: Math.max(0, Math.floor((Date.now() - since.getTime()) / 1000)),
      reasonCode: a.outcomeCode,
      nextAction:
        'reconcile with exact receipt, proof of no submit, or ' +
        'operator disposition (dead-letter / manual redeliver)',
    };
  });
}
