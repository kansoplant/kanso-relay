// Static registration: exactly one recipient, one home, one thread.
//
// The operator creates/edits the registration; the sidecar only reads and
// validates it (spec 3). Unknown fields are rejected so credential material
// or an account list cannot be smuggled into the file. homeRef/workspaceRef
// are bare local references, never absolute paths that could leak into
// health, logs or server evidence.

import { AttemptBinding, RouteKind, failClosed, isNonEmptyString } from './types';
import { PoolLeaseRequirement } from './pool-lease';

export interface Registration {
  schemaVersion: 1;
  registrationId: string;
  registrationGeneration: number;
  recipientId: string;
  providerKind: 'codex';
  routeKind: RouteKind;
  homeRef: string;
  homeIdentityLocal: string;
  /** Opaque server-safe home identity; distinct from the local one. */
  accountHomeIdentity: string;
  providerThreadRef: string;
  workspaceRef: string;
  providerVersionPin: string;
  poolLeaseRequirement: PoolLeaseRequirement;
  enabled: boolean;
  /** Protected reference to a node token, never the token value. */
  nodeTokenRef?: string;
}

const KNOWN_FIELDS = new Set([
  'schemaVersion', 'registrationId', 'registrationGeneration', 'recipientId',
  'providerKind', 'routeKind', 'homeRef', 'homeIdentityLocal',
  'accountHomeIdentity', 'providerThreadRef',
  'workspaceRef', 'providerVersionPin', 'poolLeaseRequirement', 'enabled',
  'nodeTokenRef',
]);

const BARE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function bareRef(value: unknown, field: string): string {
  if (!isNonEmptyString(value) || !BARE_REF.test(value) || value.includes('..')) {
    failClosed('registration_invalid', `${field} must be a bare local reference`);
  }
  return value as string;
}

function requiredString(value: unknown, field: string): string {
  if (!isNonEmptyString(value)) {
    failClosed('registration_invalid', `${field} must be a non-empty string`);
  }
  return value as string;
}

export function parseRegistration(input: unknown): Registration {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    failClosed('registration_invalid', 'registration must be an object');
  }
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(key)) {
      failClosed('registration_invalid', `unknown registration field: ${key}`);
    }
  }
  if (raw.schemaVersion !== 1) {
    failClosed('registration_invalid', 'schemaVersion must be 1');
  }
  if (raw.providerKind !== 'codex') {
    failClosed('registration_invalid', 'providerKind must be codex in this slice');
  }
  if (raw.routeKind !== 'app_server' && raw.routeKind !== 'queue') {
    failClosed('registration_invalid', 'routeKind must be app_server or queue');
  }
  const generation = raw.registrationGeneration;
  if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 1) {
    failClosed('registration_invalid', 'registrationGeneration must be an integer >= 1');
  }
  if (typeof raw.enabled !== 'boolean') {
    failClosed('registration_invalid', 'enabled must be a boolean');
  }
  const pool = raw.poolLeaseRequirement as Record<string, unknown> | undefined;
  if (!pool || typeof pool !== 'object' || Array.isArray(pool) ||
      Object.keys(pool).length !== 3 ||
      (pool.mode !== 'check' && pool.mode !== 'acquire') ||
      (pool.leaseScope !== 'inject_only' &&
        pool.leaseScope !== 'session_processing') ||
      (pool.ownership !== 'sidecar_owned' &&
        pool.ownership !== 'external_owned')) {
    failClosed(
      'registration_invalid',
      'poolLeaseRequirement must be exactly { mode, leaseScope, ownership } ' +
        'with contract enum values',
    );
  }
  const registration: Registration = {
    schemaVersion: 1,
    registrationId: requiredString(raw.registrationId, 'registrationId'),
    registrationGeneration: generation,
    recipientId: requiredString(raw.recipientId, 'recipientId'),
    providerKind: 'codex',
    routeKind: raw.routeKind,
    homeRef: bareRef(raw.homeRef, 'homeRef'),
    homeIdentityLocal: requiredString(raw.homeIdentityLocal, 'homeIdentityLocal'),
    accountHomeIdentity: requiredString(
      raw.accountHomeIdentity, 'accountHomeIdentity'),
    providerThreadRef: requiredString(raw.providerThreadRef, 'providerThreadRef'),
    workspaceRef: bareRef(raw.workspaceRef, 'workspaceRef'),
    providerVersionPin: requiredString(raw.providerVersionPin, 'providerVersionPin'),
    poolLeaseRequirement: {
      mode: pool.mode as PoolLeaseRequirement['mode'],
      leaseScope: pool.leaseScope as PoolLeaseRequirement['leaseScope'],
      ownership: pool.ownership as PoolLeaseRequirement['ownership'],
    },
    enabled: raw.enabled,
  };
  if (raw.nodeTokenRef !== undefined) {
    registration.nodeTokenRef = bareRef(raw.nodeTokenRef, 'nodeTokenRef');
  }
  return registration;
}

/**
 * A reload may only move to a higher generation; the same generation with a
 * different binding, or any lower generation, is refused (spec 3.2). An old
 * generation never injects again.
 */
export function assertGenerationAdvance(
  current: Registration,
  next: Registration,
): void {
  if (next.registrationId !== current.registrationId) {
    failClosed('binding_mismatch', 'registrationId changed across reload');
  }
  if (next.registrationGeneration < current.registrationGeneration) {
    failClosed('binding_mismatch', 'registration generation moved backwards');
  }
  if (next.registrationGeneration === current.registrationGeneration) {
    const bindingOf = (r: Registration) => [
      r.recipientId, r.homeRef, r.homeIdentityLocal, r.accountHomeIdentity,
      r.providerThreadRef, r.routeKind, r.providerKind,
      r.poolLeaseRequirement.mode, r.poolLeaseRequirement.leaseScope,
      r.poolLeaseRequirement.ownership,
    ].join('|');
    if (bindingOf(next) !== bindingOf(current)) {
      failClosed(
        'binding_mismatch',
        'binding changed without a generation increase',
      );
    }
  }
}

/** Exact binding match: no near-match on recipient, thread, home or route. */
export function assertBindingMatchesRegistration(
  binding: AttemptBinding,
  registration: Registration,
): void {
  const mismatches: string[] = [];
  if (binding.recipientId !== registration.recipientId) mismatches.push('recipient');
  if (binding.registrationGeneration !== registration.registrationGeneration) {
    mismatches.push('generation');
  }
  if (binding.registrationId !== registration.registrationId) {
    mismatches.push('registration');
  }
  if (binding.providerThreadRef !== registration.providerThreadRef) {
    mismatches.push('thread');
  }
  if (binding.homeIdentityLocal !== registration.homeIdentityLocal) {
    mismatches.push('home');
  }
  if (binding.accountHomeIdentity !== registration.accountHomeIdentity) {
    mismatches.push('account_home');
  }
  if (binding.routeKind !== registration.routeKind) mismatches.push('route');
  if (mismatches.length > 0) {
    failClosed('binding_mismatch', `attempt binding mismatch: ${mismatches.join(',')}`);
  }
}
