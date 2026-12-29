import {
  RegistrationGeneration,
  SessionGeneration,
} from './local-node-contract';
import { LocalNodeContractError } from './local-node-contract-validation';
import {
  POOL_LEASE_ACTORS,
  POOL_LEASE_CHECK_PURPOSES,
  POOL_LEASE_OWNERSHIPS,
  POOL_LEASE_SCOPES,
  PoolLeaseCheckRequest,
  PoolLeaseCheckResult,
  PoolLeaseHandoverReceipt,
  PoolLeaseStopReceipt,
} from './local-node-pool-contract';

/**
 * Pure validators for the Pool lease contract (C2/R6). Shape only:
 * unknown fields are rejected, an `ok` result must carry ownership,
 * lease scope, lease reference and fencing epoch bound to the exact
 * registration and both generations, and a `recheck` request must
 * name the expected current lease. No Pool call is made here.
 */

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_RE = /^[a-z0-9_]{1,64}$/;
const BARE_REF_RE = /^[A-Za-z0-9.][A-Za-z0-9._-]{0,127}$/;

function fail(field: string, message: string): never {
  throw new LocalNodeContractError('contract_invalid', field, message);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(field, `${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  raw: Record<string, unknown>,
  required: readonly string[],
): void {
  for (const key of Object.keys(raw)) {
    if (!required.includes(key)) fail(key, `unknown field: ${key}`);
  }
  for (const key of required) {
    if (!(key in raw)) fail(key, `missing field: ${key}`);
  }
}

function uuid(raw: Record<string, unknown>, field: string): string {
  const value = raw[field];
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    fail(field, `${field} must be a UUID`);
  }
  return value as string;
}

function opaque(raw: Record<string, unknown>, field: string): string {
  const value = raw[field];
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    /\s/.test(value)
  ) {
    fail(field, `${field} must be a bounded opaque string`);
  }
  return value as string;
}

function positiveInt(raw: Record<string, unknown>, field: string): number {
  const value = raw[field];
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    fail(field, `${field} must be a positive integer`);
  }
  return value as number;
}

function bareRef(raw: Record<string, unknown>, field: string): string {
  const value = raw[field];
  if (
    typeof value !== 'string' ||
    !BARE_REF_RE.test(value) ||
    value.includes('..')
  ) {
    fail(field, `${field} must be a bare local reference, not a path`);
  }
  return value as string;
}

function oneOf<T extends string>(
  raw: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
): T {
  const value = raw[field];
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(field, `${field} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

function finiteMs(raw: Record<string, unknown>, field: string): number {
  const value = raw[field];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(field, `${field} must be a finite non-negative number`);
  }
  return value;
}

export function parsePoolLeaseCheckRequest(
  value: unknown,
): PoolLeaseCheckRequest {
  const raw = record(value, 'poolLeaseCheckRequest');
  exactKeys(raw, [
    'registrationId', 'registrationGeneration', 'sessionGeneration',
    'recipientId', 'homeRef', 'purpose', 'expectedOwnership',
    'expectedLeaseScope', 'expectedPoolLeaseRef', 'expectedFencingEpoch',
  ]);
  const purpose = oneOf(raw, 'purpose', POOL_LEASE_CHECK_PURPOSES);
  const expectedPoolLeaseRef =
    raw.expectedPoolLeaseRef === null
      ? null
      : opaque(raw, 'expectedPoolLeaseRef');
  const expectedFencingEpoch =
    raw.expectedFencingEpoch === null
      ? null
      : positiveInt(raw, 'expectedFencingEpoch');
  // The expected current lease is all-or-nothing, and a recheck
  // without one can never prove ownership/fencing (C2).
  if ((expectedPoolLeaseRef === null) !== (expectedFencingEpoch === null)) {
    fail(
      'expectedPoolLeaseRef',
      'expected lease ref and fencing epoch must be set together',
    );
  }
  if (purpose === 'recheck' && expectedPoolLeaseRef === null) {
    fail('expectedPoolLeaseRef', 'recheck must name the expected current lease');
  }
  return {
    registrationId: uuid(raw, 'registrationId'),
    registrationGeneration: positiveInt(
      raw,
      'registrationGeneration',
    ) as RegistrationGeneration,
    sessionGeneration: positiveInt(
      raw,
      'sessionGeneration',
    ) as SessionGeneration,
    recipientId: uuid(raw, 'recipientId'),
    homeRef: bareRef(raw, 'homeRef'),
    purpose,
    expectedOwnership: oneOf(raw, 'expectedOwnership', POOL_LEASE_OWNERSHIPS),
    expectedLeaseScope: oneOf(raw, 'expectedLeaseScope', POOL_LEASE_SCOPES),
    expectedPoolLeaseRef,
    expectedFencingEpoch,
  };
}

export function parsePoolLeaseCheckResult(
  value: unknown,
): PoolLeaseCheckResult {
  const raw = record(value, 'poolLeaseCheckResult');
  if (raw.kind === 'ok') {
    exactKeys(raw, [
      'kind', 'registrationId', 'registrationGeneration',
      'sessionGeneration', 'recipientId', 'homeRef', 'ownership',
      'leaseScope', 'poolLeaseRef', 'fencingEpoch', 'expiresAtMs',
    ]);
    return {
      kind: 'ok',
      registrationId: uuid(raw, 'registrationId'),
      registrationGeneration: positiveInt(
        raw,
        'registrationGeneration',
      ) as RegistrationGeneration,
      sessionGeneration: positiveInt(
        raw,
        'sessionGeneration',
      ) as SessionGeneration,
      recipientId: uuid(raw, 'recipientId'),
      homeRef: bareRef(raw, 'homeRef'),
      ownership: oneOf(raw, 'ownership', POOL_LEASE_OWNERSHIPS),
      leaseScope: oneOf(raw, 'leaseScope', POOL_LEASE_SCOPES),
      poolLeaseRef: opaque(raw, 'poolLeaseRef'),
      fencingEpoch: positiveInt(raw, 'fencingEpoch'),
      expiresAtMs: finiteMs(raw, 'expiresAtMs'),
    };
  }
  if (raw.kind === 'denied' || raw.kind === 'unknown') {
    exactKeys(raw, ['kind', 'registrationId', 'homeRef', 'reasonCode']);
    if (typeof raw.reasonCode !== 'string' || !CODE_RE.test(raw.reasonCode)) {
      fail('reasonCode', 'reasonCode must be a snake_case code');
    }
    return {
      kind: raw.kind,
      registrationId: uuid(raw, 'registrationId'),
      homeRef: bareRef(raw, 'homeRef'),
      reasonCode: raw.reasonCode,
    };
  }
  return fail('kind', 'kind must be ok, denied or unknown');
}

export function parsePoolLeaseStopReceipt(
  value: unknown,
): PoolLeaseStopReceipt {
  const raw = record(value, 'poolLeaseStopReceipt');
  exactKeys(raw, [
    'poolLeaseRef', 'fencingEpoch', 'stoppedBy', 'sessionStoppedAtMs',
    'receiptRef',
  ]);
  return {
    poolLeaseRef: opaque(raw, 'poolLeaseRef'),
    fencingEpoch: positiveInt(raw, 'fencingEpoch'),
    stoppedBy: oneOf(raw, 'stoppedBy', POOL_LEASE_ACTORS),
    sessionStoppedAtMs: finiteMs(raw, 'sessionStoppedAtMs'),
    receiptRef: opaque(raw, 'receiptRef'),
  };
}

export function parsePoolLeaseHandoverReceipt(
  value: unknown,
): PoolLeaseHandoverReceipt {
  const raw = record(value, 'poolLeaseHandoverReceipt');
  exactKeys(raw, [
    'poolLeaseRef', 'fromOwnership', 'toOwnership',
    'previousFencingEpoch', 'newFencingEpoch', 'handedOverAtMs',
    'receiptRef',
  ]);
  const receipt: PoolLeaseHandoverReceipt = {
    poolLeaseRef: opaque(raw, 'poolLeaseRef'),
    fromOwnership: oneOf(raw, 'fromOwnership', POOL_LEASE_OWNERSHIPS),
    toOwnership: oneOf(raw, 'toOwnership', POOL_LEASE_OWNERSHIPS),
    previousFencingEpoch: positiveInt(raw, 'previousFencingEpoch'),
    newFencingEpoch: positiveInt(raw, 'newFencingEpoch'),
    handedOverAtMs: finiteMs(raw, 'handedOverAtMs'),
    receiptRef: opaque(raw, 'receiptRef'),
  };
  if (receipt.toOwnership === receipt.fromOwnership) {
    fail('toOwnership', 'handover must change ownership');
  }
  if (receipt.newFencingEpoch <= receipt.previousFencingEpoch) {
    fail('newFencingEpoch', 'handover fencing epoch must increase');
  }
  return receipt;
}
