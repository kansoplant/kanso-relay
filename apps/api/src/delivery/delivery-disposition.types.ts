import { ValidationError } from '../common/errors';
import { isUuid } from '../common/validation';
import {
  assertCode,
  assertDigest,
  assertOpaqueRef,
  sha256Hex,
} from './delivery.types';

/**
 * Step E disposition contract (ADR-0046; disposition contract v2
 * G1/G2/G3 as amended by the gate-closure plan): post-claim
 * defer/release, canonical confirm for non-evidence dispositions,
 * and the outstanding enumeration with journal continuity anchor.
 * The daemon's deterministic command identity is replicated here so
 * the server validates it instead of trusting a minted id; the
 * derivation itself does not change.
 */

/** UUID-shaped SHA-256 over the v1 command derivation string. */
export function commandIdFor(
  registrationId: string,
  attemptId: string,
): string {
  const hex = sha256Hex(
    `kanso-daemon-command-v1|${registrationId}|${attemptId}`,
  );
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

export interface JournalAnchor {
  journalId: string;
  lastSeq: number;
  lastHash: string;
}

export function validateJournalAnchor(value: unknown): JournalAnchor {
  const anchor = (value ?? {}) as Record<string, unknown>;
  if (
    !Number.isSafeInteger(anchor.lastSeq) ||
    (anchor.lastSeq as number) < 1
  ) {
    throw new ValidationError(
      'journalAnchor.lastSeq must be a safe integer >= 1; a fresh ' +
        'empty journal proves nothing',
      { field: 'journalAnchor.lastSeq' },
    );
  }
  return {
    journalId: (() => {
      const id = assertOpaqueRef(anchor.journalId, 'journalAnchor.journalId');
      if (id.length > 128) {
        throw new ValidationError('journalAnchor.journalId exceeds 128 chars');
      }
      return id;
    })(),
    lastSeq: anchor.lastSeq as number,
    lastHash: assertDigest(anchor.lastHash, 'journalAnchor.lastHash'),
  };
}

export type ConfirmDisposition =
  | 'deferred'
  | 'aborted_before_effect'
  | 'proven_not_submitted'
  | 'denied';

/** Fixed queue effect per disposition; never caller-chosen. */
export const CONFIRM_QUEUE_EFFECT: Record<ConfirmDisposition, string> = {
  deferred: 'pending',
  aborted_before_effect: 'pending',
  proven_not_submitted: 'pending',
  denied: 'claimed',
};

const DEFER_REASONS = ['busy', 'quota', 'not_ready'];
const DEFER_PROOF_OUTCOMES = [
  'waiting_before_accept',
  'deferred',
  'proven_not_submitted',
];

export interface DispositionBinding {
  commandId: string;
  registrationId: string;
  claimLeaseId: string;
}

export interface DeferRequest extends DispositionBinding {
  reason: string;
  notBeforeMs: number;
  provenNotSubmitted: true;
  proofOutcome: string;
  reasonCode: string;
}

export interface ConfirmRequest extends DispositionBinding {
  disposition: ConfirmDisposition;
  reasonCode: string;
}

function validateBinding(
  body: Record<string, unknown>,
): DispositionBinding {
  if (
    !isUuid(body.commandId) ||
    !isUuid(body.registrationId) ||
    !isUuid(body.claimLeaseId)
  ) {
    throw new ValidationError(
      'commandId, registrationId and claimLeaseId must be UUIDs',
    );
  }
  return {
    commandId: body.commandId,
    registrationId: body.registrationId,
    claimLeaseId: body.claimLeaseId,
  };
}

export function validateDeferRequest(
  body: Record<string, unknown>,
): DeferRequest {
  const binding = validateBinding(body);
  if (!DEFER_REASONS.includes(body.reason as string)) {
    throw new ValidationError(
      `reason must be one of ${DEFER_REASONS.join(', ')}`,
    );
  }
  if (
    !Number.isSafeInteger(body.notBeforeMs) ||
    (body.notBeforeMs as number) < 0 ||
    (body.notBeforeMs as number) > 86_400_000
  ) {
    throw new ValidationError('notBeforeMs must be an integer 0..86400000');
  }
  // Defer proof is provenNotSubmitted (including a deferred /
  // waiting_before_accept outcome after inject_started was journaled
  // but before any submit): injectStarted===false is unreachable in
  // the real journal order and is not accepted as proof here.
  if (body.provenNotSubmitted !== true) {
    throw new ValidationError(
      'provenNotSubmitted must be true; without zero-send proof ' +
        'the attempt holds in_doubt, it is never deferred',
    );
  }
  if (body.outcome !== undefined) {
    throw new ValidationError(
      'outcome is not part of the defer contract; use proofOutcome',
    );
  }
  const proofOutcome = assertCode(body.proofOutcome, 'proofOutcome');
  if (!DEFER_PROOF_OUTCOMES.includes(proofOutcome)) {
    throw new ValidationError(
      `proofOutcome must be one of ${DEFER_PROOF_OUTCOMES.join(', ')}`,
    );
  }
  return {
    ...binding,
    reason: body.reason as string,
    notBeforeMs: body.notBeforeMs as number,
    provenNotSubmitted: true,
    proofOutcome,
    reasonCode: assertCode(body.reasonCode, 'reasonCode'),
  };
}

export function validateConfirmRequest(
  body: Record<string, unknown>,
): ConfirmRequest {
  const binding = validateBinding(body);
  if (
    typeof body.disposition !== 'string' ||
    !Object.hasOwn(CONFIRM_QUEUE_EFFECT, body.disposition)
  ) {
    throw new ValidationError(
      'disposition must be deferred|aborted_before_effect|' +
        'proven_not_submitted|denied',
    );
  }
  return {
    ...binding,
    disposition: body.disposition as ConfirmDisposition,
    reasonCode: assertCode(body.reasonCode, 'reasonCode'),
  };
}

export interface OutstandingCheckRequest {
  registrationId: string;
  journalAnchor: JournalAnchor;
}

export function validateOutstandingCheckRequest(
  body: Record<string, unknown>,
): OutstandingCheckRequest {
  if (!isUuid(body.registrationId)) {
    throw new ValidationError('registrationId must be a UUID');
  }
  return {
    registrationId: body.registrationId,
    journalAnchor: validateJournalAnchor(body.journalAnchor),
  };
}

/** Canonical payload hash for disposition idempotency comparison. */
export function dispositionPayloadHash(parts: unknown[]): string {
  return sha256Hex(JSON.stringify(parts));
}
