// Local vs server projections of an attempt binding (contract C1).
//
// The journal and the Pool/preflight/submit ports are LOCAL: they may
// see homeRef, homeIdentityLocal and providerThreadRef. The server
// must never receive those: admission, permission recheck and canonical
// confirmation carry only the server projection, whose home identity is
// the opaque accountHomeIdentity. The two projections are built by
// explicit field lists (never by deleting keys from a copy), and a
// runtime guard rejects a server-bound object that somehow carries a
// local-only field, so a future field cannot leak by accident.

import { AttemptBinding, failClosed, isNonEmptyString } from './types';
import { canonicalJson, sha256Hex } from './journal-record';

/** Server-safe binding: exactly the delivery-owner fields, no locals. */
export interface ServerAttemptProjection {
  recipientId: string;
  messageId: string;
  deliveryId: string;
  attemptId: string;
  attemptNo: number;
  nodeId: string;
  registrationId: string;
  registrationGeneration: number;
  sessionGeneration: number;
  routeEpoch: number;
  claimLeaseId: string;
  commandId: string;
  payloadDigest: string;
  capabilityVersion: number;
  accountHomeIdentity: string;
}

/** Local-only binding view for Pool, preflight and the submit route. */
export interface LocalAttemptProjection extends AttemptBinding {
  homeRef: string;
  workspaceRef: string;
}

export const LOCAL_ONLY_FIELDS = [
  'homeRef', 'homeIdentityLocal', 'providerThreadRef', 'workspaceRef',
] as const;

export function serverProjectionOf(
  binding: AttemptBinding,
): ServerAttemptProjection {
  return {
    recipientId: binding.recipientId,
    messageId: binding.messageId,
    deliveryId: binding.deliveryId,
    attemptId: binding.attemptId,
    attemptNo: binding.attemptNo,
    nodeId: binding.nodeId,
    registrationId: binding.registrationId,
    registrationGeneration: binding.registrationGeneration,
    sessionGeneration: binding.sessionGeneration,
    routeEpoch: binding.routeEpoch,
    claimLeaseId: binding.claimLeaseId,
    commandId: binding.commandId,
    payloadDigest: binding.payloadDigest,
    capabilityVersion: binding.capabilityVersion,
    accountHomeIdentity: binding.accountHomeIdentity,
  };
}

export function localProjectionOf(
  binding: AttemptBinding,
  local: { homeRef: string; workspaceRef: string },
): LocalAttemptProjection {
  return { ...binding, homeRef: local.homeRef, workspaceRef: local.workspaceRef };
}

/** Fail closed if a server-bound value carries any local-only field. */
export function assertServerProjectionClean(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  for (const field of LOCAL_ONLY_FIELDS) {
    if (field in (value as Record<string, unknown>)) {
      failClosed(
        'local_field_in_server_projection',
        `local-only field ${field} must never reach the server`,
      );
    }
  }
}

type ServerFieldSpec =
  | { kind: 'string' }
  | { kind: 'integer'; min: number };

/**
 * Canonical server-projection field set with value types, in canonical
 * order. The `Record` type makes this table exhaustive over
 * `ServerAttemptProjection`: adding a projection field without a spec
 * here (or a spec without a field) is a compile error. Identity fields
 * are non-empty strings; attempt/generation/epoch/version counters are
 * integers, positive where the counter cannot be zero
 * (`registrationGeneration` mirrors registration parsing).
 */
const SERVER_FIELD_SPECS: Record<
  keyof ServerAttemptProjection, ServerFieldSpec
> = {
  recipientId: { kind: 'string' },
  messageId: { kind: 'string' },
  deliveryId: { kind: 'string' },
  attemptId: { kind: 'string' },
  attemptNo: { kind: 'integer', min: 1 },
  nodeId: { kind: 'string' },
  registrationId: { kind: 'string' },
  registrationGeneration: { kind: 'integer', min: 1 },
  sessionGeneration: { kind: 'integer', min: 0 },
  routeEpoch: { kind: 'integer', min: 0 },
  claimLeaseId: { kind: 'string' },
  commandId: { kind: 'string' },
  payloadDigest: { kind: 'string' },
  capabilityVersion: { kind: 'integer', min: 1 },
  accountHomeIdentity: { kind: 'string' },
};

/** Required canonical fields, in the order mismatches are reported. */
export const SERVER_PROJECTION_FIELDS: readonly (
  keyof ServerAttemptProjection
)[] = Object.freeze(
  Object.keys(SERVER_FIELD_SPECS) as (keyof ServerAttemptProjection)[],
);

const SERVER_FIELD_SET: ReadonlySet<string> = new Set(SERVER_PROJECTION_FIELDS);

function isCanonicalValue(spec: ServerFieldSpec, value: unknown): boolean {
  return spec.kind === 'string'
    ? isNonEmptyString(value)
    : typeof value === 'number' && Number.isInteger(value) &&
        value >= spec.min;
}

/**
 * Field names where a supplied server projection (e.g. an admission
 * grant's binding, untrusted at runtime despite its static type) is not
 * exactly the expected canonical projection; empty means exact.
 *
 * Comparison iterates the fixed required field list, never the
 * supplied object's own keys, so a missing field is a mismatch rather
 * than silently uncompared: an empty or partial grant binding reports
 * every absent identity/generation/lease field. A field also
 * mismatches when either side is malformed for its canonical type
 * (empty/non-string identity, non-integer or out-of-range counter), so
 * a malformed value cannot pass by matching an equally malformed
 * expectation. Unknown supplied keys (including local-only fields) are
 * reported after the required fields, sorted, so ordering is stable
 * regardless of the supplied object's key order. A non-object supplied
 * value mismatches on every required field.
 */
export function serverProjectionMismatches(
  supplied: unknown,
  expected: ServerAttemptProjection,
): string[] {
  const record = supplied !== null && typeof supplied === 'object' &&
      !Array.isArray(supplied)
    ? supplied as Record<string, unknown>
    : null;
  const mismatches: string[] = [];
  for (const field of SERVER_PROJECTION_FIELDS) {
    const spec = SERVER_FIELD_SPECS[field];
    if (!record ||
        !Object.prototype.hasOwnProperty.call(record, field) ||
        !isCanonicalValue(spec, record[field]) ||
        !isCanonicalValue(spec, expected?.[field]) ||
        record[field] !== expected[field]) {
      mismatches.push(field);
    }
  }
  if (record) {
    const unknown = Object.keys(record)
      .filter((key) => !SERVER_FIELD_SET.has(key))
      .sort();
    // Bound the reported name: mismatch lists land in journaled reason
    // codes, and an unknown key's length is supplier-controlled.
    mismatches.push(...unknown.map((key) => key.slice(0, 64)));
  }
  return mismatches;
}

/** Stable fingerprint of the exact local binding, for permit/journal. */
export function bindingFingerprint(binding: AttemptBinding): string {
  return sha256Hex(canonicalJson(binding));
}
