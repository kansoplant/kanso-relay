import { createHash } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { RelayApiError, ValidationError } from '../common/errors';
import { isUuid } from '../common/validation';

/**
 * S1 admission/evidence contract types (spec 2026-12-29 §9).
 * Error codes are the spec §9.3 codes verbatim so a node can tell
 * "certainly not granted" from "grant may have committed": every
 * denial below is a definite no-grant; only a lost response is
 * ambiguous, and it is resolved by retrying the same command_id.
 */
export const DELIVERY_CAPABILITY_VERSION = 1;

export type DeliveryErrorCode =
  | 'admission_conflict'
  | 'in_doubt_hold'
  | 'stale_epoch'
  | 'stale_generation'
  | 'lease_expired'
  | 'binding_mismatch'
  | 'capability_mismatch'
  | 'evidence_conflict'
  | 'receipt_insufficient'
  | 'registration_revoked'
  | 'terminal_delivery'
  | 'disposition_conflict'
  | 'outstanding_conflict'
  | 'route_epoch_mismatch'
  | 'registration_conflict';

export class DeliveryError extends RelayApiError {
  constructor(
    code: DeliveryErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(code, HttpStatus.CONFLICT, message, details);
  }
}

export interface AuthenticatedNode {
  nodeId: string;
  tenantId: string;
  name: string;
}

export interface RequestWithNode {
  deliveryNode?: AuthenticatedNode;
  headers: Record<string, string | string[] | undefined>;
}

/** Immutable delivery-owner binding returned with a grant (§2.1). */
export interface DeliveryOwnerBinding {
  recipientAgentId: string;
  messageId: string;
  deliveryId: string;
  attemptId: string;
  attemptNo: number;
  nodeId: string;
  registrationId: string;
  registrationGeneration: number;
  sessionGeneration: number;
  routeEpoch: number;
  leaseId: string;
  commandId: string;
  payloadDigest: string;
  capabilityVersion: number;
  /** Hashes only (G5/G6): raw home/thread refs never leave the node. */
  accountHomeIdentityHash: string;
  providerThreadRefHash: string | null;
}

/**
 * Live permission to perform the inject side effect, checked at
 * `checkedAt` and bounded by the claim lease (`validUntil`). This
 * is deliberately separate from the historical grant: a replayed
 * or looked-up grant with `allowed: false` proves admission once
 * committed (so evidence can be reconciled) but must never be
 * used to inject.
 */
export interface InjectPermission {
  allowed: boolean;
  checkedAt: string;
  validUntil: string | null;
  denialCode: DeliveryErrorCode | null;
}

export interface AdmissionGrant {
  admissionId: string;
  evidenceState: string;
  admittedAt: string;
  binding: DeliveryOwnerBinding;
  /** True when this response replays an earlier committed grant. */
  idempotentReplay: boolean;
  injectPermission: InjectPermission;
}

export interface AdmissionRequest {
  commandId: string;
  /** Journal continuity anchor carried into the grant transaction
   * (G3); validated monotonically against the registration. */
  journalAnchor?: import('./delivery-disposition.types').JournalAnchor | null;
  registrationId: string;
  sessionGeneration: number;
  routeEpoch: number;
  leaseId: string;
  payloadDigest: string;
  capabilityVersion: number;
}

export type EvidenceKind =
  | 'accepted_to_session'
  | 'refused_before_inject'
  | 'failed_definite'
  | 'in_doubt_report';

export interface EvidenceRequest {
  evidenceId: string;
  kind: EvidenceKind;
  admissionId: string;
  commandId: string;
  registrationId: string;
  sessionGeneration: number;
  routeEpoch: number;
  providerKind: string;
  providerSessionRef: string;
  providerThreadRef?: string | null;
  accountHomeIdentity: string;
  payloadDigest: string;
  observedAt?: string | null;
  outcomeDetailCode: string;
  /** Producer's side-effect classification; required to exit hold. */
  sideEffect: 'none' | 'accepted' | 'unknown';
}

export interface EvidenceResult {
  evidenceId: string;
  attemptId: string;
  deliveryId: string;
  evidenceState: string;
  serverReceivedAt: string;
  idempotentReplay: boolean;
  /** Who appended the fact: the owning node, or an operator
   * reconciling late evidence for a revoked node's old attempt.
   * Appending evidence never grants inject rights. */
  actorKind: 'node' | 'operator';
}

const DIGEST_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[a-z0-9_]{1,64}$/;

export function assertDigest(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DIGEST_RE.test(value)) {
    throw new ValidationError(`Invalid ${field}: must be sha256 hex`, {
      field,
    });
  }
  return value;
}

export function assertCode(value: unknown, field: string): string {
  if (typeof value !== 'string' || !CODE_RE.test(value)) {
    throw new ValidationError(
      `Invalid ${field}: must be a snake_case code`,
      { field },
    );
  }
  return value;
}

export function assertOpaqueRef(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    /[\s]/.test(value)
  ) {
    throw new ValidationError(
      `Invalid ${field}: must be a bounded opaque ref`,
      { field },
    );
  }
  return value;
}

export function assertPositiveInt(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new ValidationError(`Invalid ${field}: must be a positive int`, {
      field,
    });
  }
  return value as number;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Server-expected payload digest persisted at claim time. It binds
 * the attempt to the exact stored message version (ciphertext hash)
 * without decrypting or storing content; the node copies it into
 * its journal intent and must present it at admission and in every
 * receipt, so a receipt for another message/attempt never matches.
 */
export function expectedPayloadDigest(input: {
  messageId: string;
  deliveryId: string;
  attemptId: string;
  recipientAgentId: string;
  contentCiphertext: Buffer;
}): string {
  const ciphertextHash = createHash('sha256')
    .update(input.contentCiphertext)
    .digest('hex');
  return sha256Hex(
    [
      'kanso-delivery-payload-v1',
      input.messageId,
      input.deliveryId,
      input.attemptId,
      input.recipientAgentId,
      ciphertextHash,
    ].join('|'),
  );
}

/** Canonical evidence payload hash for idempotency comparison. */
export function evidencePayloadHash(req: EvidenceRequest): string {
  return sha256Hex(
    JSON.stringify([
      req.kind,
      req.admissionId,
      req.commandId,
      req.registrationId,
      req.sessionGeneration,
      req.routeEpoch,
      req.providerKind,
      sha256Hex(req.providerSessionRef),
      req.providerThreadRef ? sha256Hex(req.providerThreadRef) : null,
      sha256Hex(req.accountHomeIdentity),
      req.payloadDigest,
      req.observedAt ?? null,
      req.outcomeDetailCode,
      req.sideEffect,
    ]),
  );
}

export function validateAdmissionRequest(
  body: Record<string, unknown>,
): AdmissionRequest {
  if (!isUuid(body.commandId) || !isUuid(body.registrationId) || !isUuid(body.leaseId)) {
    throw new ValidationError(
      'commandId, registrationId and leaseId must be UUIDs',
    );
  }
  return {
    commandId: body.commandId,
    journalAnchor:
      body.journalAnchor == null
        ? null
        : validateAdmissionAnchor(body.journalAnchor),
    registrationId: body.registrationId,
    sessionGeneration: assertPositiveInt(
      body.sessionGeneration,
      'sessionGeneration',
    ),
    routeEpoch: assertPositiveInt(body.routeEpoch, 'routeEpoch'),
    leaseId: body.leaseId,
    payloadDigest: assertDigest(body.payloadDigest, 'payloadDigest'),
    capabilityVersion: assertPositiveInt(
      body.capabilityVersion,
      'capabilityVersion',
    ),
  };
}

const EVIDENCE_KINDS: EvidenceKind[] = [
  'accepted_to_session',
  'refused_before_inject',
  'failed_definite',
  'in_doubt_report',
];

export function validateEvidenceRequest(
  body: Record<string, unknown>,
): EvidenceRequest {
  if (
    !isUuid(body.admissionId) ||
    !isUuid(body.commandId) ||
    !isUuid(body.registrationId)
  ) {
    throw new ValidationError(
      'admissionId, commandId and registrationId must be UUIDs',
    );
  }
  if (
    typeof body.evidenceId !== 'string' ||
    body.evidenceId.length === 0 ||
    body.evidenceId.length > 128
  ) {
    throw new ValidationError('evidenceId must be 1..128 chars');
  }
  if (!EVIDENCE_KINDS.includes(body.kind as EvidenceKind)) {
    throw new ValidationError(
      `kind must be one of ${EVIDENCE_KINDS.join(', ')}`,
    );
  }
  if (!['none', 'accepted', 'unknown'].includes(body.sideEffect as string)) {
    throw new ValidationError('sideEffect must be none|accepted|unknown');
  }
  return {
    evidenceId: body.evidenceId,
    kind: body.kind as EvidenceKind,
    admissionId: body.admissionId,
    commandId: body.commandId,
    registrationId: body.registrationId,
    sessionGeneration: assertPositiveInt(
      body.sessionGeneration,
      'sessionGeneration',
    ),
    routeEpoch: assertPositiveInt(body.routeEpoch, 'routeEpoch'),
    providerKind: assertCode(body.providerKind, 'providerKind'),
    providerSessionRef: assertOpaqueRef(
      body.providerSessionRef,
      'providerSessionRef',
    ),
    providerThreadRef:
      body.providerThreadRef == null
        ? null
        : assertOpaqueRef(body.providerThreadRef, 'providerThreadRef'),
    accountHomeIdentity: assertOpaqueRef(
      body.accountHomeIdentity,
      'accountHomeIdentity',
    ),
    payloadDigest: assertDigest(body.payloadDigest, 'payloadDigest'),
    observedAt:
      body.observedAt == null ? null : String(body.observedAt),
    outcomeDetailCode: assertCode(
      body.outcomeDetailCode,
      'outcomeDetailCode',
    ),
    sideEffect: body.sideEffect as EvidenceRequest['sideEffect'],
  };
}

function validateAdmissionAnchor(value: unknown): {
  journalId: string;
  lastSeq: number;
  lastHash: string;
} {
  const anchor = (value ?? {}) as Record<string, unknown>;
  if (!Number.isSafeInteger(anchor.lastSeq) || (anchor.lastSeq as number) < 1) {
    throw new ValidationError(
      'journalAnchor.lastSeq must be a safe integer >= 1',
    );
  }
  const journalId = assertOpaqueRef(
    anchor.journalId,
    'journalAnchor.journalId',
  );
  if (journalId.length > 128) {
    throw new ValidationError('journalAnchor.journalId exceeds 128 chars');
  }
  return {
    journalId,
    lastSeq: anchor.lastSeq as number,
    lastHash: assertDigest(anchor.lastHash, 'journalAnchor.lastHash'),
  };
}
