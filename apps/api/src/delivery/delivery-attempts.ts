import { randomUUID } from 'node:crypto';
import { EntityManager } from 'typeorm';
import { Message } from '../database/entities/message.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import {
  DeliveryAttempt,
  DeliveryEvidenceState,
} from '../database/entities/delivery-attempt.entity';
import {
  DeliveryRegistration,
  DeliveryRegistrationStatus,
  DeliveryRouteMode,
  DeliveryRouteOwnership,
} from '../database/entities/delivery-registration.entity';
import { commandIdFor } from './delivery-disposition.types';
import { appendDeliveryEvent } from './delivery-events';
import {
  DELIVERY_CAPABILITY_VERSION,
  DeliveryError,
  expectedPayloadDigest,
} from './delivery.types';

/**
 * Attempt lifecycle helpers executed inside queue transactions
 * (claim / lease-expiry sweep). The delivery module owns the attempt
 * tables; the queue module calls these with its transaction manager
 * so claim, attempt creation and hold transitions commit atomically
 * with the queue update (one owner per table, ARCHITECTURE §4).
 */

export interface ClaimAttemptInfo {
  /** Server-bound provenance (G5): message/delivery/node/
   * registration generation/home+thread hashes, so the daemon
   * never falls back to local context for these fields. */
  messageId: string;
  deliveryId: string;
  nodeId: string;
  registrationGeneration: number;
  accountHomeIdentityHash: string;
  providerThreadRefHash: string | null;
  /** Deterministic v1 command identity for this attempt. */
  commandId: string;
  attemptId: string;
  attemptNo: number;
  capabilityVersion: number;
  routeMode: DeliveryRouteMode;
  routeEpoch: number;
  sessionGeneration: number;
  registrationId: string;
  leaseId: string;
  payloadDigest: string;
}

export async function loadRouteOwnership(
  manager: EntityManager,
  recipientAgentId: string,
): Promise<DeliveryRouteOwnership | null> {
  return manager
    .getRepository(DeliveryRouteOwnership)
    .findOne({ where: { recipientAgentId } });
}

/**
 * Cutover gate for claim (S1 §1.4, §10.2): a recipient on
 * `admission_required` may only be claimed by the route's active
 * registration; the legacy watcher/hook path (no registration) is
 * refused so two routes never claim/inject the same recipient.
 * Returns the registration to bind attempts to, or null for legacy.
 */
export async function assertClaimRoute(
  manager: EntityManager,
  recipientAgentId: string,
  registrationId: string | undefined,
): Promise<{
  route: DeliveryRouteOwnership;
  registration: DeliveryRegistration;
} | null> {
  const route = await loadRouteOwnership(manager, recipientAgentId);
  if (!route || route.routeMode === DeliveryRouteMode.Legacy) return null;
  if (!registrationId || registrationId !== route.registrationId) {
    throw new DeliveryError(
      'admission_conflict',
      'Recipient route is admission_required; claim must name the ' +
        'active registration',
      { routeEpoch: Number(route.routeEpoch) },
    );
  }
  const registration = await manager
    .getRepository(DeliveryRegistration)
    .findOne({ where: { id: registrationId } });
  if (
    !registration ||
    registration.status !== DeliveryRegistrationStatus.Active ||
    registration.recipientAgentId !== recipientAgentId
  ) {
    throw new DeliveryError(
      'registration_revoked',
      'Registration is not active for this recipient',
    );
  }
  return { route, registration };
}

/** Create one not_admitted attempt per claimed entry (same tx). */
export async function createAttemptsOnClaim(
  manager: EntityManager,
  entries: QueueEntry[],
  route: DeliveryRouteOwnership,
  registration: DeliveryRegistration,
  leaseId: string,
): Promise<Map<string, ClaimAttemptInfo>> {
  const out = new Map<string, ClaimAttemptInfo>();
  if (entries.length === 0) return out;
  const messages = await manager
    .getRepository(Message)
    .find({ where: entries.map((e) => ({ id: e.messageId })) });
  const messageById = new Map(messages.map((m) => [m.id, m]));
  const repo = manager.getRepository(DeliveryAttempt);
  for (const entry of entries) {
    const rows: { next_no: number }[] = await manager.query(
      `SELECT COALESCE(MAX(attempt_no), 0) + 1 AS next_no
         FROM delivery_attempts WHERE delivery_id = $1`,
      [entry.id],
    );
    const attemptId = randomUUID();
    const message = messageById.get(entry.messageId);
    const attempt = await repo.save(
      repo.create({
        id: attemptId,
        tenantId: entry.tenantId,
        deliveryId: entry.id,
        messageId: entry.messageId,
        recipientAgentId: entry.recipientAgentId,
        attemptNo: Number(rows[0].next_no),
        capabilityVersion: DELIVERY_CAPABILITY_VERSION,
        routeMode: DeliveryRouteMode.AdmissionRequired,
        evidenceState: DeliveryEvidenceState.NotAdmitted,
        registrationId: registration.id,
        nodeId: null,
        sessionGeneration: registration.sessionGeneration,
        routeEpoch: route.routeEpoch,
        leaseId,
        commandId: null,
        payloadDigest: expectedPayloadDigest({
          messageId: entry.messageId,
          deliveryId: entry.id,
          attemptId,
          recipientAgentId: entry.recipientAgentId,
          contentCiphertext: message?.contentCiphertext ?? Buffer.alloc(0),
        }),
        admissionId: null,
        admittedAt: null,
        disposition: null,
        dispositionReasonCode: null,
        dispositionAt: null,
        dispositionNextRetryAt: null,
        dispositionAttemptCountRestored: false,
        outcomeCode: null,
        outcomeAt: null,
        closedAt: null,
        version: 0,
      }),
    );
    out.set(entry.id, {
      messageId: entry.messageId,
      deliveryId: entry.id,
      nodeId: registration.nodeId,
      registrationGeneration: Number(registration.registrationGeneration),
      accountHomeIdentityHash: registration.accountHomeIdentityHash,
      providerThreadRefHash: registration.providerThreadRefHash,
      commandId: commandIdFor(registration.id, attempt.id),
      attemptId: attempt.id,
      attemptNo: attempt.attemptNo,
      capabilityVersion: attempt.capabilityVersion,
      routeMode: attempt.routeMode,
      routeEpoch: Number(attempt.routeEpoch),
      sessionGeneration: Number(attempt.sessionGeneration),
      registrationId: attempt.registrationId,
      leaseId: attempt.leaseId,
      payloadDigest: attempt.payloadDigest,
    });
  }
  return out;
}

/**
 * Lease-expiry sweep for attempts (S1 §3.4.4, §6.1), run inside the
 * requeue transaction before any queue entry moves:
 * - admitted + lease expired + no outcome -> in_doubt hold (the
 *   queue entry must NOT requeue; requeue branches exclude it).
 * - not_admitted + lease expired -> attempt closed, queue entry may
 *   requeue and a later claim creates a fresh attempt.
 * Returns how many attempts entered in_doubt.
 */
export async function expireAttempts(
  manager: EntityManager,
  recipientAgentId: string | undefined,
  now: Date,
): Promise<number> {
  const recipientPredicate = recipientAgentId
    ? 'AND a.recipient_agent_id = $2'
    : '';
  const params = recipientAgentId ? [now, recipientAgentId] : [now];
  const admittedRows: { id: string }[] = await manager.query(
    `SELECT a.id FROM delivery_attempts a
       JOIN queue_entries q ON q.id = a.delivery_id
      WHERE a.evidence_state = 'admitted' AND a.closed_at IS NULL
        AND q.status = 'claimed' AND q.leased_until IS NOT NULL
        AND q.leased_until <= $1 ${recipientPredicate}
      FOR UPDATE OF a`,
    params,
  );
  const repo = manager.getRepository(DeliveryAttempt);
  for (const row of admittedRows) {
    const attempt = await repo.findOne({ where: { id: row.id } });
    if (!attempt) continue;
    attempt.evidenceState = DeliveryEvidenceState.InDoubt;
    attempt.outcomeCode = 'lease_expired_after_admission';
    attempt.outcomeAt = now;
    attempt.version += 1;
    await repo.save(attempt);
    await appendDeliveryEvent(manager, attempt, {
      eventKind: 'in_doubt_hold',
      fromState: DeliveryEvidenceState.Admitted,
      toState: DeliveryEvidenceState.InDoubt,
      actorKind: 'system',
      detailCode: 'lease_expired_after_admission',
      serverReceivedAt: now,
    });
  }
  await manager.query(
    `UPDATE delivery_attempts a
        SET closed_at = $1, outcome_code = 'lease_expired_before_admission',
            outcome_at = $1, version = version + 1, updated_at = $1
       FROM queue_entries q
      WHERE q.id = a.delivery_id
        AND a.evidence_state = 'not_admitted' AND a.closed_at IS NULL
        AND q.status = 'claimed' AND q.leased_until IS NOT NULL
        AND q.leased_until <= $1 ${recipientPredicate}`,
    params,
  );
  return admittedRows.length;
}

/**
 * SQL predicate fragment: queue entry has no attempt that blocks
 * requeue/dead-letter (admitted, in_doubt, or accepted awaiting
 * ACK). `$alias` is the queue_entries alias/column prefix context.
 */
export const NO_BLOCKING_ATTEMPT_SQL = `NOT EXISTS (
  SELECT 1 FROM delivery_attempts da
   WHERE da.delivery_id = queue_entries.id
     AND ((da.evidence_state IN ('admitted', 'in_doubt')
            AND da.closed_at IS NULL)
          OR da.evidence_state = 'accepted_to_session')
     AND NOT (da.evidence_state = 'accepted_to_session'
              AND queue_entries.status = 'acked')
)`;

/**
 * Move a registration's admitted attempts to in_doubt (revoke /
 * supersede / node revoke). Never requeues: the inject side effect
 * is unproven until exact receipt or operator disposition (§6.1).
 */
export async function holdAdmittedAttempts(
  manager: EntityManager,
  registrationId: string,
  reasonCode: string,
): Promise<void> {
  const attempts = await manager.getRepository(DeliveryAttempt).find({
    where: {
      registrationId,
      evidenceState: DeliveryEvidenceState.Admitted,
    },
  });
  const now = new Date();
  for (const attempt of attempts) {
    attempt.evidenceState = DeliveryEvidenceState.InDoubt;
    attempt.outcomeCode = reasonCode;
    attempt.outcomeAt = now;
    attempt.version += 1;
    await manager.getRepository(DeliveryAttempt).save(attempt);
    await appendDeliveryEvent(manager, attempt, {
      eventKind: 'in_doubt_hold',
      fromState: DeliveryEvidenceState.Admitted,
      toState: DeliveryEvidenceState.InDoubt,
      actorKind: 'system',
      detailCode: reasonCode,
      serverReceivedAt: now,
    });
  }
}
