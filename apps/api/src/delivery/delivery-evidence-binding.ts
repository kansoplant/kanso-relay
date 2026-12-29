import { EntityManager } from 'typeorm';
import { DeliveryAttempt } from '../database/entities/delivery-attempt.entity';
import { DeliveryRegistration } from '../database/entities/delivery-registration.entity';
import {
  DeliveryError,
  EvidenceRequest,
  sha256Hex,
} from './delivery.types';

/** Operator authorised to append late evidence to a historical
 * attempt (admin scope, enforced by controller guards). */
export interface EvidenceReconciler {
  agentId: string;
  handle: string;
  tenantId: string;
}

export type EvidenceActor =
  | { kind: 'node'; nodeId: string; tenantId: string }
  | { kind: 'operator'; reconciler: EvidenceReconciler };

/**
 * Actor ownership gate, enforced BEFORE any idempotent-replay
 * success or conflict is returned (S-A1): a node may submit or
 * replay evidence only for its own attempt, so an unrelated
 * same-tenant node gets the same binding denial on first
 * submission and on replay of a recorded evidence_id, and learns
 * nothing about whether that id exists. Operators own no node;
 * their admin scope is enforced by the controller guards and the
 * caller checks tenant before this gate.
 */
export function assertEvidenceActorOwnership(
  actor: EvidenceActor,
  attempt: DeliveryAttempt,
  req: EvidenceRequest,
): void {
  if (actor.kind === 'node' && attempt.nodeId !== actor.nodeId) {
    throw new DeliveryError(
      req.kind === 'accepted_to_session'
        ? 'receipt_insufficient'
        : 'binding_mismatch',
      'Receipt does not exactly match the delivery owner binding',
      { mismatches: ['node'] },
    );
  }
}

/**
 * Exact receipt binding against the immutable owner binding and the
 * registration's hashed session/thread/account-home refs. Shared by
 * the owning-node path and operator late-evidence reconcile: the
 * operator is bound by the same admission/command/registration
 * fields and gains no node/inject rights from appending a fact.
 */
export async function assertExactEvidenceBinding(
  manager: EntityManager,
  actor: EvidenceActor,
  attempt: DeliveryAttempt,
  req: EvidenceRequest,
): Promise<DeliveryRegistration> {
  if (!attempt.admissionId || !attempt.commandId) {
    throw new DeliveryError(
      'receipt_insufficient',
      'Attempt has no admission grant to bind a receipt to',
    );
  }
  const mismatches: string[] = [];
  // Node actor must be the original owner; operator reconcile is
  // bound by admission/command/registration below and gains no
  // node rights, so there is no caller node to compare.
  if (actor.kind === 'node' && attempt.nodeId !== actor.nodeId) {
    mismatches.push('node');
  }
  if (attempt.admissionId !== req.admissionId) mismatches.push('admission');
  if (attempt.commandId !== req.commandId) mismatches.push('command');
  if (attempt.registrationId !== req.registrationId) {
    mismatches.push('registration');
  }
  if (attempt.payloadDigest !== req.payloadDigest) {
    mismatches.push('payloadDigest');
  }
  if (Number(attempt.routeEpoch) !== req.routeEpoch) {
    mismatches.push('routeEpoch');
  }
  if (Number(attempt.sessionGeneration) !== req.sessionGeneration) {
    mismatches.push('sessionGeneration');
  }
  const registration = await manager
    .getRepository(DeliveryRegistration)
    .findOne({ where: { id: attempt.registrationId } });
  if (!registration) {
    throw new DeliveryError('binding_mismatch', 'Registration missing');
  }
  if (registration.providerKind !== req.providerKind) {
    mismatches.push('providerKind');
  }
  if (
    registration.providerSessionRefHash !== sha256Hex(req.providerSessionRef)
  ) {
    mismatches.push('providerSessionRef');
  }
  if (
    registration.providerThreadRefHash &&
    registration.providerThreadRefHash !==
      (req.providerThreadRef ? sha256Hex(req.providerThreadRef) : null)
  ) {
    mismatches.push('providerThreadRef');
  }
  if (
    registration.accountHomeIdentityHash !==
    sha256Hex(req.accountHomeIdentity)
  ) {
    mismatches.push('accountHomeIdentity');
  }
  if (mismatches.length > 0) {
    throw new DeliveryError(
      req.kind === 'accepted_to_session'
        ? 'receipt_insufficient'
        : 'binding_mismatch',
      'Receipt does not exactly match the delivery owner binding',
      { mismatches },
    );
  }
  // A superseded/revoked registration's already-granted attempt
  // may still receive exact evidence (node while it lives, else
  // operator reconcile); it may not admit new work.
  return registration;
}
