// Pre-submit gate (J-A1 + J-A2): the last checks before inject_started.
//
// Order is deliberate. The awaited checks run Pool recheck, then local
// preflight (model/policy/process/thread/idle/integrity), then a FRESH
// current-permission recheck with the server as the last awaited step,
// so a permission invalidated while Pool/preflight were in flight is
// still caught. After the last await, everything is re-validated
// synchronously at gate-exit time -- permission expiry, Pool lease
// expiry, preflight freshness, exact bindings -- so expiry during any
// await also fails closed. The caller then appends inject_started and
// submits with no further await in between. Any failure is
// provably-before-effect: zero submits, abort through canonical gate.

import { AttemptBinding, SidecarError } from './types';
import { Registration } from './registration';
import {
  ExpectedPoolLease, PoolLeaseCheckPurpose, PoolLeaseCheckRequest,
  PoolLeaseChecker, assertPoolLeaseOk, expectedLeaseOf,
} from './pool-lease';
import {
  AdmissionClient, AdmissionGrant, evaluateInjectPermission,
  permissionRecheckRequestOf,
} from './admission';
import { PreflightChecker, evaluatePreflight } from './preflight';
import {
  localProjectionOf, serverProjectionMismatches, serverProjectionOf,
} from './projections';
import { ContinuityAnchor } from './continuity-anchor';

export interface PreSubmitGateDeps {
  pool: PoolLeaseChecker;
  admission: AdmissionClient;
  preflight: PreflightChecker;
  nowMs: () => number;
  minLeaseValidityMs: number;
  minPermissionValidityMs: number;
  preflightMaxAgeMs: number;
}

export type PreSubmitGateResult =
  | {
      ok: true;
      permissionValidUntilMs: number;
      /** Expected lease with expiry refreshed by the recheck. */
      expectedLease: ExpectedPoolLease;
    }
  | { ok: false; reasonCode: string };

/** Build a C2 Pool check request for this attempt/registration. */
export function poolCheckRequest(
  binding: AttemptBinding,
  registration: Registration,
  purpose: PoolLeaseCheckPurpose,
  expected: ExpectedPoolLease | null,
): PoolLeaseCheckRequest {
  const requirement = registration.poolLeaseRequirement;
  return {
    registrationId: registration.registrationId,
    registrationGeneration: registration.registrationGeneration,
    sessionGeneration: binding.sessionGeneration,
    recipientId: registration.recipientId,
    homeRef: registration.homeRef,
    purpose,
    expectedOwnership: requirement.ownership,
    expectedLeaseScope: requirement.leaseScope,
    expectedPoolLeaseRef: expected?.poolLeaseRef ?? null,
    expectedFencingEpoch: expected?.fencingEpoch ?? null,
  };
}

export async function runPreSubmitGate(input: {
  binding: AttemptBinding;
  registration: Registration;
  grant: AdmissionGrant;
  expectedLease: ExpectedPoolLease;
  journalAnchor: ContinuityAnchor;
  deps: PreSubmitGateDeps;
}): Promise<PreSubmitGateResult> {
  const { binding, registration, grant, deps } = input;
  const fail = (reasonCode: string): PreSubmitGateResult => ({
    ok: false, reasonCode,
  });

  // The retained grant must be for this exact attempt; a grant for a
  // different binding never authorises this inject.
  const mismatches = serverProjectionMismatches(
    grant.binding, serverProjectionOf(binding),
  );
  if (mismatches.length > 0) {
    return fail(`admission_grant_binding_mismatch:${mismatches.join(',')}`);
  }

  // 1. Pool recheck against the expected lease persisted in the intent.
  let recheckedLease: ExpectedPoolLease;
  try {
    const ok = await assertPoolLeaseOk(
      deps.pool,
      poolCheckRequest(binding, registration, 'recheck', input.expectedLease),
      deps.nowMs(),
      deps.minLeaseValidityMs,
    );
    recheckedLease = expectedLeaseOf(ok);
  } catch (error) {
    return fail(error instanceof SidecarError ? error.code : 'pool_lease_unknown');
  }

  // 2. Local preflight: model/policy/process/thread/idle/integrity.
  const preflightRequest = {
    binding: localProjectionOf(binding, registration),
    admissionId: grant.admissionId,
  };
  let observation;
  try {
    observation = await deps.preflight.check(preflightRequest);
  } catch {
    return fail('preflight_unknown');
  }

  // 3. Fresh current-permission recheck: last awaited step.
  let permission;
  try {
    permission = await deps.admission.recheckInjectPermission(
      permissionRecheckRequestOf(binding, grant.admissionId, input.journalAnchor),
    );
  } catch {
    return fail('inject_permission_unknown');
  }

  // Synchronous re-validation at gate-exit time: anything that expired
  // or went stale during the awaits above fails closed here.
  const nowMs = deps.nowMs();
  const permissionVerdict = evaluateInjectPermission(
    permission, nowMs, deps.minPermissionValidityMs,
  );
  if (!permissionVerdict.ok) return fail(permissionVerdict.reasonCode);
  if (recheckedLease.expiresAtMs - nowMs < deps.minLeaseValidityMs) {
    return fail('pool_lease_stale');
  }
  const preflightVerdict = evaluatePreflight(
    observation, preflightRequest, nowMs, deps.preflightMaxAgeMs,
  );
  if (!preflightVerdict.ok) return fail(preflightVerdict.reasonCode);

  return {
    ok: true,
    permissionValidUntilMs: permissionVerdict.validUntilMs,
    expectedLease: recheckedLease,
  };
}
