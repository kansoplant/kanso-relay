// Shared types for the local node daemon sidecar slice.
//
// Scope (spec 2026-12-29): one static registration binding exactly one
// recipient, one explicitly configured Codex home and one thread; a durable
// append-only journal; a Pool lease *check* interface; crash/ambiguous
// outcomes settle as in_doubt and are never reinjected. This package never
// reads credentials and never selects an account.

export type RouteKind = 'app_server' | 'queue';

/**
 * Immutable local binding of one delivery attempt, recorded from intent
 * on. It binds BOTH generations (contract C1): the local static
 * `registrationGeneration` and the server target-session
 * `sessionGeneration` are different counters; a mismatch in either is
 * stale. This is the LOCAL projection: it carries `homeIdentityLocal`
 * and `providerThreadRef`, which must never leave the machine. Anything
 * sent to the server goes through `serverProjectionOf` (projections.ts),
 * which carries only the opaque `accountHomeIdentity`.
 */
export interface AttemptBinding {
  recipientId: string;
  messageId: string;
  deliveryId: string;
  attemptId: string;
  attemptNo: number;
  nodeId: string;
  registrationId: string;
  registrationGeneration: number;
  sessionGeneration: number;
  /** Server route-ownership fencing; not the Pool fencingEpoch. */
  routeEpoch: number;
  /** Server queue claim lease; not the Pool poolLeaseRef. */
  claimLeaseId: string;
  providerThreadRef: string;
  /** Local home identity (volume + file id style), never an absolute path. */
  homeIdentityLocal: string;
  /** Opaque, server-safe home identity; never an alias of the local one. */
  accountHomeIdentity: string;
  routeKind: RouteKind;
  /** Minted once per attempt, journaled + fsynced before admission. */
  commandId: string;
  /** Digest of the payload; the payload itself is never journaled. */
  payloadDigest: string;
  capabilityVersion: number;
}

export type Transition =
  | 'journal_initialized'
  | 'intent_prepared'
  | 'admission_granted'
  | 'admission_denied'
  | 'admission_unknown'
  | 'inject_started'
  | 'outcome_recorded'
  | 'evidence_reported'
  | 'canonical_confirmed'
  | 'settled'
  | 'aborted_before_effect'
  | 'in_doubt'
  | 'reconciled_delivered'
  | 'reconciled_not_injected'
  | 'recovery_hold'
  | 'registration_generation_changed';

/**
 * Final local disposition of an attempt. Every disposition except
 * `in_doubt` must be confirmed canonically by the server before the
 * attempt may be journaled `settled` or ACKed to the caller.
 */
export type AttemptDisposition =
  | 'delivered'
  | 'deferred'
  | 'failed_before_effect'
  | 'aborted_before_effect'
  | 'reconciled_not_injected'
  | 'in_doubt';

export type RouteOutcomeKind =
  | 'delivered_evidence'
  | 'waiting_before_accept'
  | 'refused_before_accept'
  | 'failed_before_effect'
  | 'ambiguous'
  | 'protocol_mismatch';

export type DetailValue = string | number | boolean | null;
export type RecordDetail = Record<string, DetailValue>;

export interface JournalRecord {
  v: 1;
  seq: number;
  /** Wall-clock observation time; ordering relies on seq, not this. */
  tsMs: number;
  registrationId: string;
  commandId: string | null;
  transition: Transition;
  binding: AttemptBinding | null;
  detail: RecordDetail;
  prevHash: string;
  /** SHA-256 of the canonical payload bytes; also the next prevHash. */
  hash: string;
}

export class SidecarError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SidecarError';
    this.code = code;
  }
}

export function failClosed(code: string, message: string): never {
  throw new SidecarError(code, message);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
