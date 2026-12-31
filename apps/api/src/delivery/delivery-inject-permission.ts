import { EntityManager } from 'typeorm';
import { Message } from '../database/entities/message.entity';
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
  DeliveryRouteMode,
  DeliveryRouteOwnership,
} from '../database/entities/delivery-registration.entity';
import {
  AdmissionGrant,
  DELIVERY_CAPABILITY_VERSION,
  DeliveryErrorCode,
  InjectPermission,
} from './delivery.types';

/**
 * Current inject permission, evaluated separately from the
 * historical admission grant (Codex S1 review). A grant proves
 * admission was committed at `admittedAt`; it is NOT standing
 * permission to inject. Replay/lookup after a lost response must
 * re-check the live lease, node/registration status, route epoch
 * and session generation, and only `injectPermission.allowed`
 * authorises the side effect. Denied replay still returns the
 * historical binding (in the error details / lookup body) so the
 * caller can reconcile evidence for the old attempt without
 * injecting again.
 */
export interface InjectPermissionInput {
  now: Date;
  entry: Pick<QueueEntry, 'status' | 'batchId' | 'leasedUntil' | 'tenantId'>;
  attempt: Pick<
    DeliveryAttempt,
    | 'evidenceState'
    | 'closedAt'
    | 'leaseId'
    | 'nodeId'
    | 'registrationId'
    | 'recipientAgentId'
    | 'tenantId'
    | 'routeEpoch'
    | 'sessionGeneration'
    | 'capabilityVersion'
  >;
  node: Pick<DeliveryNode, 'id' | 'tenantId' | 'status'> | null;
  registration: Pick<
    DeliveryRegistration,
    'id' | 'nodeId' | 'recipientAgentId' | 'tenantId' | 'status' | 'sessionGeneration'
  > | null;
  route: Pick<
    DeliveryRouteOwnership,
    'routeMode' | 'registrationId' | 'routeEpoch' | 'tenantId'
  > | null;
  message: Pick<Message, 'status' | 'expiresAt'> | null;
  heldOrQuarantined: boolean;
}

function denied(
  now: Date,
  denialCode: DeliveryErrorCode,
): InjectPermission {
  return {
    allowed: false,
    checkedAt: now.toISOString(),
    validUntil: null,
    denialCode,
  };
}

export function evaluateInjectPermission(
  input: InjectPermissionInput,
): InjectPermission {
  const { now, entry, attempt, node, registration, route, message } = input;
  if (attempt.evidenceState === DeliveryEvidenceState.InDoubt) {
    return denied(now, 'in_doubt_hold');
  }
  if (
    attempt.closedAt ||
    attempt.evidenceState !== DeliveryEvidenceState.Admitted
  ) {
    // Accepted/refused/failed (or never admitted): the historical
    // grant is settled history, never a fresh inject right.
    return denied(now, 'admission_conflict');
  }
  if (
    entry.status === QueueEntryStatus.Acked ||
    entry.status === QueueEntryStatus.DeadLetter
  ) {
    return denied(now, 'terminal_delivery');
  }
  if (
    entry.status !== QueueEntryStatus.Claimed ||
    entry.batchId !== attempt.leaseId
  ) {
    return denied(now, 'admission_conflict');
  }
  if (!entry.leasedUntil || entry.leasedUntil <= now) {
    return denied(now, 'lease_expired');
  }
  if (
    !message ||
    message.status === 'expired' ||
    message.status === 'dead_letter' ||
    (message.expiresAt && message.expiresAt <= now)
  ) {
    return denied(now, 'terminal_delivery');
  }
  if (input.heldOrQuarantined || entry.tenantId !== attempt.tenantId) {
    return denied(now, 'admission_conflict');
  }
  if (attempt.capabilityVersion !== DELIVERY_CAPABILITY_VERSION) {
    return denied(now, 'capability_mismatch');
  }
  if (
    !node ||
    node.id !== attempt.nodeId ||
    node.tenantId !== attempt.tenantId ||
    node.status !== DeliveryNodeStatus.Active ||
    !registration ||
    registration.id !== attempt.registrationId ||
    registration.status !== DeliveryRegistrationStatus.Active
  ) {
    return denied(now, 'registration_revoked');
  }
  if (
    registration.nodeId !== attempt.nodeId ||
    registration.recipientAgentId !== attempt.recipientAgentId ||
    registration.tenantId !== attempt.tenantId
  ) {
    return denied(now, 'binding_mismatch');
  }
  if (
    Number(registration.sessionGeneration) !==
    Number(attempt.sessionGeneration)
  ) {
    return denied(now, 'stale_generation');
  }
  if (
    !route ||
    route.tenantId !== attempt.tenantId ||
    route.routeMode !== DeliveryRouteMode.AdmissionRequired ||
    route.registrationId !== attempt.registrationId
  ) {
    return denied(now, 'admission_conflict');
  }
  if (Number(route.routeEpoch) !== Number(attempt.routeEpoch)) {
    return denied(now, 'stale_epoch');
  }
  return {
    allowed: true,
    checkedAt: now.toISOString(),
    // Permission cannot outlive the claim lease or message expiry;
    // inject inside this bound or treat the outcome as in_doubt,
    // never re-inject on the old grant.
    validUntil: new Date(
      Math.min(
        entry.leasedUntil.getTime(),
        message.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY,
      ),
    ).toISOString(),
    denialCode: null,
  };
}

/** Load the live rows behind a grant and evaluate permission now. */
export async function loadInjectPermission(
  manager: EntityManager,
  entry: QueueEntry,
  attempt: DeliveryAttempt,
  now = new Date(),
): Promise<InjectPermission> {
  const node = attempt.nodeId
    ? await manager
        .getRepository(DeliveryNode)
        .findOne({ where: { id: attempt.nodeId } })
    : null;
  const registration = await manager
    .getRepository(DeliveryRegistration)
    .findOne({ where: { id: attempt.registrationId } });
  const route = await manager
    .getRepository(DeliveryRouteOwnership)
    .findOne({ where: { recipientAgentId: attempt.recipientAgentId } });
  const message = await manager
    .getRepository(Message)
    .findOne({ where: { id: attempt.messageId } });
  const disposition: { id: string }[] = await manager.query(
    `SELECT id FROM message_dispositions
      WHERE message_id = $1 AND recipient_agent_id = $2`,
    [attempt.messageId, attempt.recipientAgentId],
  );
  return evaluateInjectPermission({
    now,
    entry,
    attempt,
    node,
    registration,
    route,
    message,
    heldOrQuarantined: disposition.length > 0,
  });
}

export function toAdmissionGrant(
  attempt: DeliveryAttempt,
  idempotentReplay: boolean,
  injectPermission: InjectPermission,
  registration: Pick<
    DeliveryRegistration,
    | 'registrationGeneration'
    | 'accountHomeIdentityHash'
    | 'providerThreadRefHash'
  > | null,
): AdmissionGrant {
  return {
    admissionId: attempt.admissionId as string,
    evidenceState: attempt.evidenceState,
    admittedAt: (attempt.admittedAt as Date).toISOString(),
    idempotentReplay,
    injectPermission,
    binding: {
      recipientAgentId: attempt.recipientAgentId,
      messageId: attempt.messageId,
      deliveryId: attempt.deliveryId,
      attemptId: attempt.id,
      attemptNo: attempt.attemptNo,
      nodeId: attempt.nodeId as string,
      registrationId: attempt.registrationId,
      registrationGeneration: registration
        ? Number(registration.registrationGeneration)
        : Number(attempt.sessionGeneration),
      sessionGeneration: Number(attempt.sessionGeneration),
      routeEpoch: Number(attempt.routeEpoch),
      leaseId: attempt.leaseId,
      commandId: attempt.commandId as string,
      payloadDigest: attempt.payloadDigest,
      capabilityVersion: attempt.capabilityVersion,
      accountHomeIdentityHash: registration?.accountHomeIdentityHash ?? '',
      providerThreadRefHash: registration?.providerThreadRefHash ?? null,
    },
  };
}
