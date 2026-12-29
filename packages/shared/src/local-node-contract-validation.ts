import {
  AccountHomeIdentity,
  AttemptDigestBinding,
  DeliveryOwnerBinding,
  EVIDENCE_KINDS,
  HomeIdentityLocal,
  PROVIDER_KINDS,
  ReceiptBinding,
  RegistrationBinding,
  RegistrationGeneration,
  ROUTE_KINDS,
  SIDE_EFFECTS,
  SessionGeneration,
} from './local-node-contract';
import {
  POOL_LEASE_MODES,
  POOL_LEASE_OWNERSHIPS,
  POOL_LEASE_SCOPES,
} from './local-node-pool-contract';

/**
 * Pure validators for the Local Node shared contract (R6).
 *
 * These functions only check shape: unknown fields are rejected so a
 * credential, account list or absolute path cannot be smuggled through
 * a binding, and every failure is a deterministic code. They perform
 * no I/O, grant no admission, project no evidence and call no Pool.
 * The JSON Schema in `local-node-contract.schema.json` describes the
 * same shapes; tests run both against one fixture corpus.
 */

export class LocalNodeContractError extends Error {
  readonly code: string;
  readonly field: string;

  constructor(code: string, field: string, message: string) {
    super(message);
    this.name = 'LocalNodeContractError';
    this.code = code;
    this.field = field;
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST_RE = /^[0-9a-f]{64}$/;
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
  optional: readonly string[] = [],
): void {
  for (const key of Object.keys(raw)) {
    if (!required.includes(key) && !optional.includes(key)) {
      fail(key, `unknown field: ${key}`);
    }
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

function opaque(
  raw: Record<string, unknown>,
  field: string,
  maxLength: number,
): string {
  const value = raw[field];
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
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

function digest(raw: Record<string, unknown>, field: string): string {
  const value = raw[field];
  if (typeof value !== 'string' || !DIGEST_RE.test(value)) {
    fail(field, `${field} must be sha256 hex`);
  }
  return value as string;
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

function opaqueNoPath(raw: Record<string, unknown>, field: string): string {
  const value = opaque(raw, field, 512);
  if (value.includes('/') || value.includes('\\')) {
    fail(field, `${field} must be opaque, never a path`);
  }
  return value;
}

/** Server-safe home identity; branded apart from the local identity. */
function accountHomeIdentity(
  raw: Record<string, unknown>,
  field: string,
): AccountHomeIdentity {
  return opaqueNoPath(raw, field) as AccountHomeIdentity;
}

/** Local-only home identity; branded apart from the server-safe one. */
function homeIdentityLocal(
  raw: Record<string, unknown>,
  field: string,
): HomeIdentityLocal {
  return opaqueNoPath(raw, field) as HomeIdentityLocal;
}

function registrationGeneration(
  raw: Record<string, unknown>,
  field: string,
): RegistrationGeneration {
  return positiveInt(raw, field) as RegistrationGeneration;
}

function sessionGeneration(
  raw: Record<string, unknown>,
  field: string,
): SessionGeneration {
  return positiveInt(raw, field) as SessionGeneration;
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

export function parseDeliveryOwnerBinding(
  value: unknown,
): DeliveryOwnerBinding {
  const raw = record(value, 'deliveryOwnerBinding');
  // Server-safe shape: both generations, opaque account home
  // identity only. `homeIdentityLocal`/`homeRef` are unknown fields
  // here and rejected, so local identity cannot reach the server.
  exactKeys(raw, [
    'recipientId', 'messageId', 'deliveryId', 'attemptId', 'attemptNo',
    'nodeId', 'registrationId', 'registrationGeneration',
    'sessionGeneration', 'routeEpoch', 'claimLeaseId', 'commandId',
    'payloadDigest', 'capabilityVersion', 'accountHomeIdentity',
  ]);
  return {
    recipientId: uuid(raw, 'recipientId'),
    messageId: uuid(raw, 'messageId'),
    deliveryId: uuid(raw, 'deliveryId'),
    attemptId: uuid(raw, 'attemptId'),
    attemptNo: positiveInt(raw, 'attemptNo'),
    nodeId: uuid(raw, 'nodeId'),
    registrationId: uuid(raw, 'registrationId'),
    registrationGeneration: registrationGeneration(
      raw,
      'registrationGeneration',
    ),
    sessionGeneration: sessionGeneration(raw, 'sessionGeneration'),
    routeEpoch: positiveInt(raw, 'routeEpoch'),
    claimLeaseId: uuid(raw, 'claimLeaseId'),
    commandId: opaque(raw, 'commandId', 128),
    payloadDigest: digest(raw, 'payloadDigest'),
    capabilityVersion: positiveInt(raw, 'capabilityVersion'),
    accountHomeIdentity: accountHomeIdentity(raw, 'accountHomeIdentity'),
  };
}

export function parseAttemptDigestBinding(
  value: unknown,
): AttemptDigestBinding {
  const raw = record(value, 'attemptDigestBinding');
  exactKeys(raw, [
    'schemaVersion', 'recipientId', 'messageId', 'deliveryId',
    'attemptId', 'commandId', 'serverDeliveryBindingDigest',
    'submittedContentDigest',
  ]);
  if (raw.schemaVersion !== 1) fail('schemaVersion', 'schemaVersion must be 1');
  const submitted = raw.submittedContentDigest;
  if (
    typeof submitted !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(submitted)
  ) {
    fail(
      'submittedContentDigest',
      'submittedContentDigest must be sha256:-prefixed hex',
    );
  }
  return {
    schemaVersion: 1,
    recipientId: uuid(raw, 'recipientId'),
    messageId: uuid(raw, 'messageId'),
    deliveryId: uuid(raw, 'deliveryId'),
    attemptId: uuid(raw, 'attemptId'),
    commandId: opaque(raw, 'commandId', 128),
    serverDeliveryBindingDigest: digest(
      raw,
      'serverDeliveryBindingDigest',
    ) as AttemptDigestBinding['serverDeliveryBindingDigest'],
    submittedContentDigest:
      submitted as AttemptDigestBinding['submittedContentDigest'],
  };
}

export function parseRegistrationBinding(value: unknown): RegistrationBinding {
  const raw = record(value, 'registrationBinding');
  exactKeys(
    raw,
    [
      'schemaVersion', 'registrationId', 'registrationGeneration',
      'recipientId', 'providerKind', 'routeKind', 'homeRef',
      'homeIdentityLocal', 'accountHomeIdentity', 'providerThreadRef',
      'workspaceRef', 'providerVersionPin', 'poolLeaseRequirement',
      'enabled',
    ],
    ['nodeTokenRef'],
  );
  if (raw.schemaVersion !== 1) fail('schemaVersion', 'schemaVersion must be 1');
  if (typeof raw.enabled !== 'boolean') fail('enabled', 'enabled must be boolean');
  const pool = record(raw.poolLeaseRequirement, 'poolLeaseRequirement');
  exactKeys(pool, ['mode', 'leaseScope', 'ownership']);
  const binding: RegistrationBinding = {
    schemaVersion: 1,
    registrationId: uuid(raw, 'registrationId'),
    registrationGeneration: registrationGeneration(
      raw,
      'registrationGeneration',
    ),
    recipientId: uuid(raw, 'recipientId'),
    providerKind: oneOf(raw, 'providerKind', PROVIDER_KINDS),
    routeKind: oneOf(raw, 'routeKind', ROUTE_KINDS),
    homeRef: bareRef(raw, 'homeRef'),
    homeIdentityLocal: homeIdentityLocal(raw, 'homeIdentityLocal'),
    accountHomeIdentity: accountHomeIdentity(raw, 'accountHomeIdentity'),
    providerThreadRef: opaque(raw, 'providerThreadRef', 512),
    workspaceRef: bareRef(raw, 'workspaceRef'),
    providerVersionPin: opaque(raw, 'providerVersionPin', 512),
    poolLeaseRequirement: {
      mode: oneOf(pool, 'mode', POOL_LEASE_MODES),
      leaseScope: oneOf(pool, 'leaseScope', POOL_LEASE_SCOPES),
      ownership: oneOf(pool, 'ownership', POOL_LEASE_OWNERSHIPS),
    },
    enabled: raw.enabled,
  };
  if (raw.nodeTokenRef !== undefined) {
    binding.nodeTokenRef = bareRef(raw, 'nodeTokenRef');
  }
  return binding;
}

export function parseReceiptBinding(value: unknown): ReceiptBinding {
  const raw = record(value, 'receiptBinding');
  exactKeys(raw, [
    'evidenceId', 'evidenceKind', 'recipientId', 'messageId', 'deliveryId',
    'attemptId', 'admissionId', 'commandId', 'nodeId', 'registrationId',
    'registrationGeneration', 'sessionGeneration', 'routeEpoch',
    'providerKind', 'providerSessionRef', 'providerThreadRef',
    'accountHomeIdentity', 'payloadDigest', 'observedAt',
    'outcomeDetailCode', 'sideEffect',
  ]);
  if (
    raw.observedAt !== null &&
    (typeof raw.observedAt !== 'string' || raw.observedAt.length > 64)
  ) {
    fail('observedAt', 'observedAt must be a bounded string or null');
  }
  if (
    typeof raw.outcomeDetailCode !== 'string' ||
    !CODE_RE.test(raw.outcomeDetailCode)
  ) {
    fail('outcomeDetailCode', 'outcomeDetailCode must be a snake_case code');
  }
  return {
    evidenceId: opaque(raw, 'evidenceId', 128),
    evidenceKind: oneOf(raw, 'evidenceKind', EVIDENCE_KINDS),
    recipientId: uuid(raw, 'recipientId'),
    messageId: uuid(raw, 'messageId'),
    deliveryId: uuid(raw, 'deliveryId'),
    attemptId: uuid(raw, 'attemptId'),
    admissionId: uuid(raw, 'admissionId'),
    commandId: opaque(raw, 'commandId', 128),
    nodeId: uuid(raw, 'nodeId'),
    registrationId: uuid(raw, 'registrationId'),
    registrationGeneration: registrationGeneration(
      raw,
      'registrationGeneration',
    ),
    sessionGeneration: sessionGeneration(raw, 'sessionGeneration'),
    routeEpoch: positiveInt(raw, 'routeEpoch'),
    providerKind: oneOf(raw, 'providerKind', PROVIDER_KINDS),
    providerSessionRef: opaque(raw, 'providerSessionRef', 512),
    providerThreadRef:
      raw.providerThreadRef === null
        ? null
        : opaque(raw, 'providerThreadRef', 512),
    accountHomeIdentity: accountHomeIdentity(raw, 'accountHomeIdentity'),
    payloadDigest: digest(raw, 'payloadDigest'),
    observedAt: raw.observedAt as string | null,
    outcomeDetailCode: raw.outcomeDetailCode,
    sideEffect: oneOf(raw, 'sideEffect', SIDE_EFFECTS),
  };
}

/**
 * Pure field-by-field comparison of a receipt against the granted
 * owner binding. Returns the mismatching field names (empty = exact
 * match). Deciding what a mismatch means — hold, conflict, reconcile —
 * belongs to the evidence slice, not to this contract.
 */
export function receiptBindingMismatches(
  binding: DeliveryOwnerBinding,
  receipt: ReceiptBinding,
): string[] {
  const fields = [
    'recipientId', 'messageId', 'deliveryId', 'attemptId', 'nodeId',
    'registrationId', 'registrationGeneration', 'sessionGeneration',
    'routeEpoch', 'commandId', 'payloadDigest', 'accountHomeIdentity',
  ] as const;
  return fields.filter((field) => binding[field] !== receipt[field]);
}
