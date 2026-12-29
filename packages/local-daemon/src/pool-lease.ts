// Pool lease port (contract C2 + R6 session lease lifecycle).
//
// Pool is the sole owner of eligibility/acquire/activate/renew/release
// and fencing for an account home. The sidecar only ever asks about the
// exact home in its registration; it never selects or rotates an
// account and never reads credentials. The concrete Pool API is open
// point O3, so this slice defines the semantics and the fail-closed
// evaluation, not a wire protocol.
//
// C2: an `ok` result is never accepted on home + expiry alone. It must
// carry the current ownership, lease scope, lease reference and fencing
// epoch, bound to the exact registration, BOTH generations and
// recipient, and evaluation compares all of that against the caller's
// expected current lease. A `pre_intent` check with no expected lease
// yet only establishes the candidate ownership to fsync into the
// intent; only a `recheck` whose expected lease matches may proceed
// toward inject. `unknown` and `stale` fail closed exactly like
// `denied`; there is no fallback home.
//
// R6: a `session_processing` lease renews for the whole time the
// session/process is active; attempt settled and ACK neither end the
// renew duty nor trigger release. Who renews/releases follows
// ownership: `external_owned` means an external owner acquired the
// lease and the sidecar only observes -- it must never renew or
// release a lease it does not own.

import { RecordDetail, failClosed } from './types';

export type PoolLeaseMode = 'check' | 'acquire';
export type PoolLeaseScope = 'inject_only' | 'session_processing';
export type PoolLeaseOwnership = 'sidecar_owned' | 'external_owned';
export type PoolLeaseActor = 'sidecar' | 'external_owner';
export type PoolLeaseCheckPurpose = 'pre_intent' | 'recheck';

/** What a registration declares it needs from Pool, before any attempt. */
export interface PoolLeaseRequirement {
  mode: PoolLeaseMode;
  leaseScope: PoolLeaseScope;
  ownership: PoolLeaseOwnership;
}

export function poolLeaseOwnerActor(
  ownership: PoolLeaseOwnership,
): PoolLeaseActor {
  return ownership === 'sidecar_owned' ? 'sidecar' : 'external_owner';
}

/**
 * Check request at the local/Pool boundary (`homeRef` never reaches the
 * KANSO server). `expectedPoolLeaseRef`/`expectedFencingEpoch` name the
 * current lease the caller already holds in its journal; both are null
 * only for a `pre_intent` check before a lease exists, and both are
 * mandatory for `recheck`.
 */
export interface PoolLeaseCheckRequest {
  registrationId: string;
  registrationGeneration: number;
  sessionGeneration: number;
  recipientId: string;
  homeRef: string;
  purpose: PoolLeaseCheckPurpose;
  expectedOwnership: PoolLeaseOwnership;
  expectedLeaseScope: PoolLeaseScope;
  expectedPoolLeaseRef: string | null;
  expectedFencingEpoch: number | null;
}

export type PoolLeaseOk = {
  kind: 'ok';
  registrationId: string;
  registrationGeneration: number;
  sessionGeneration: number;
  recipientId: string;
  /** Echo of the checked home; anything else is a mismatch. */
  homeRef: string;
  ownership: PoolLeaseOwnership;
  leaseScope: PoolLeaseScope;
  /** Lease reference only, never a credential. */
  poolLeaseRef: string;
  /** Pool fencing counter; unrelated to server `routeEpoch`. */
  fencingEpoch: number;
  expiresAtMs: number;
};

export type PoolLeaseCheckResult =
  | PoolLeaseOk
  | { kind: 'denied'; registrationId: string; homeRef: string; reasonCode: string }
  | { kind: 'unknown'; registrationId: string; homeRef: string; reasonCode: string };

export interface PoolLeaseChecker {
  check(request: PoolLeaseCheckRequest): Promise<PoolLeaseCheckResult>;
}

export type PoolLeaseVerdict = 'ok' | 'denied' | 'unknown' | 'stale';

/** The expected current lease persisted in the attempt journal. */
export interface ExpectedPoolLease {
  poolLeaseRef: string;
  fencingEpoch: number;
  ownership: PoolLeaseOwnership;
  leaseScope: PoolLeaseScope;
  expiresAtMs: number;
}

export function expectedLeaseOf(ok: PoolLeaseOk): ExpectedPoolLease {
  return {
    poolLeaseRef: ok.poolLeaseRef,
    fencingEpoch: ok.fencingEpoch,
    ownership: ok.ownership,
    leaseScope: ok.leaseScope,
    expiresAtMs: ok.expiresAtMs,
  };
}

/** Scalar journal detail for the expected lease (local journal only). */
export function expectedLeaseDetail(lease: ExpectedPoolLease): RecordDetail {
  return {
    poolLeaseRef: lease.poolLeaseRef,
    poolFencingEpoch: lease.fencingEpoch,
    poolOwnership: lease.ownership,
    poolLeaseScope: lease.leaseScope,
    poolLeaseExpiresAtMs: lease.expiresAtMs,
  };
}

export function expectedLeaseFromDetail(
  detail: RecordDetail,
): ExpectedPoolLease | null {
  const { poolLeaseRef, poolFencingEpoch, poolOwnership, poolLeaseScope } =
    detail;
  if (typeof poolLeaseRef !== 'string' || !poolLeaseRef ||
      typeof poolFencingEpoch !== 'number' ||
      (poolOwnership !== 'sidecar_owned' && poolOwnership !== 'external_owned') ||
      (poolLeaseScope !== 'inject_only' && poolLeaseScope !== 'session_processing')) {
    return null;
  }
  return {
    poolLeaseRef,
    fencingEpoch: poolFencingEpoch,
    ownership: poolOwnership,
    leaseScope: poolLeaseScope,
    expiresAtMs: typeof detail.poolLeaseExpiresAtMs === 'number'
      ? detail.poolLeaseExpiresAtMs : 0,
  };
}

/**
 * Server-safe lease projection: ownership/scope/fencing facts only.
 * `homeRef` is local and never appears here.
 */
export interface ServerPoolLeaseProjection {
  ownership: PoolLeaseOwnership;
  leaseScope: PoolLeaseScope;
  fencingEpoch: number;
}

export function serverPoolLeaseProjection(
  lease: ExpectedPoolLease,
): ServerPoolLeaseProjection {
  return {
    ownership: lease.ownership,
    leaseScope: lease.leaseScope,
    fencingEpoch: lease.fencingEpoch,
  };
}

/**
 * Pure verdict evaluation at a point in time (C2). Identity or
 * ownership mismatch is `unknown`; a superseded lease/fencing or a
 * lease about to expire is `stale`. Both fail closed.
 */
export function evaluatePoolLease(
  result: PoolLeaseCheckResult,
  request: PoolLeaseCheckRequest,
  nowMs: number,
  minValidityMs: number,
): PoolLeaseVerdict {
  if (result.registrationId !== request.registrationId) return 'unknown';
  if (result.homeRef !== request.homeRef) return 'unknown';
  if (result.kind === 'denied') return 'denied';
  if (result.kind === 'unknown') return 'unknown';
  if (
    result.registrationGeneration !== request.registrationGeneration ||
    result.sessionGeneration !== request.sessionGeneration ||
    result.recipientId !== request.recipientId ||
    result.ownership !== request.expectedOwnership ||
    result.leaseScope !== request.expectedLeaseScope ||
    !result.poolLeaseRef ||
    !Number.isSafeInteger(result.fencingEpoch) ||
    result.fencingEpoch < 1
  ) {
    return 'unknown';
  }
  if (request.purpose === 'recheck') {
    if (!request.expectedPoolLeaseRef || request.expectedFencingEpoch === null) {
      return 'unknown';
    }
  }
  if (
    request.expectedPoolLeaseRef !== null &&
    result.poolLeaseRef !== request.expectedPoolLeaseRef
  ) {
    return 'stale';
  }
  if (
    request.expectedFencingEpoch !== null &&
    result.fencingEpoch !== request.expectedFencingEpoch
  ) {
    return 'stale';
  }
  if (!Number.isFinite(result.expiresAtMs)) return 'unknown';
  if (result.expiresAtMs - nowMs < minValidityMs) return 'stale';
  return 'ok';
}

/** Check the configured home and throw fail-closed unless verdict is ok. */
export async function assertPoolLeaseOk(
  checker: PoolLeaseChecker,
  request: PoolLeaseCheckRequest,
  nowMs: number,
  minValidityMs: number,
): Promise<PoolLeaseOk> {
  let result: PoolLeaseCheckResult;
  try {
    result = await checker.check({ ...request });
  } catch {
    failClosed('pool_lease_unknown', 'Pool lease check failed; not injecting');
  }
  const verdict = evaluatePoolLease(result!, request, nowMs, minValidityMs);
  if (verdict !== 'ok') {
    failClosed(`pool_lease_${verdict}`, `Pool lease verdict ${verdict}; not injecting`);
  }
  return result as PoolLeaseOk;
}

// ------------------------------------------------------- R6 lifecycle

/** Proof the session/process stopped, issued by the lease owner. */
export interface PoolLeaseStopReceipt {
  poolLeaseRef: string;
  fencingEpoch: number;
  stoppedBy: PoolLeaseActor;
  sessionStoppedAtMs: number;
  receiptRef: string;
}

/** Proof renew/release duty changed hands; fencing must increase. */
export interface PoolLeaseHandoverReceipt {
  poolLeaseRef: string;
  fromOwnership: PoolLeaseOwnership;
  toOwnership: PoolLeaseOwnership;
  previousFencingEpoch: number;
  newFencingEpoch: number;
  handedOverAtMs: number;
  receiptRef: string;
}

export interface PoolLeaseLifecycleState {
  ownership: PoolLeaseOwnership;
  leaseScope: PoolLeaseScope;
  poolLeaseRef: string;
  fencingEpoch: number;
  sessionActive: boolean;
  /** Attempt facts; neither ends a `session_processing` lease (R6). */
  attemptSettled: boolean;
  attemptAcked: boolean;
  stopReceipt: PoolLeaseStopReceipt | null;
  handoverReceipt: PoolLeaseHandoverReceipt | null;
}

export type PoolLeaseLifecycleDecision =
  | { action: 'renew' | 'release'; actor: PoolLeaseActor; reasonCode: string }
  | {
      action: 'observe_only';
      actor: 'sidecar';
      responsibleActor: PoolLeaseActor;
      reasonCode: string;
    }
  | { action: 'hold_for_receipt'; actor: 'sidecar'; reasonCode: string };

function renewDecision(
  ownership: PoolLeaseOwnership,
  reasonCode: string,
): PoolLeaseLifecycleDecision {
  const actor = poolLeaseOwnerActor(ownership);
  if (actor !== 'sidecar') {
    return { action: 'observe_only', actor: 'sidecar', responsibleActor: actor, reasonCode };
  }
  return { action: 'renew', actor, reasonCode };
}

function releaseDecision(
  ownership: PoolLeaseOwnership,
  reasonCode: string,
): PoolLeaseLifecycleDecision {
  const actor = poolLeaseOwnerActor(ownership);
  if (actor !== 'sidecar') {
    return { action: 'observe_only', actor: 'sidecar', responsibleActor: actor, reasonCode };
  }
  return { action: 'release', actor, reasonCode };
}

/**
 * Pure renew/release decision for one lease (R6). The sidecar acts
 * only on a `sidecar_owned` lease; on an `external_owned` lease it
 * observes and the external owner renews/releases -- the decision
 * vocabulary cannot express a sidecar renew/release of an external
 * lease. A `session_processing` lease renews while the session is
 * active regardless of attempt settled/ACK, and releases only against
 * a matching stop receipt once inactive. Any receipt that does not
 * match the current lease/fencing/owner holds for reconcile.
 */
export function decidePoolLeaseLifecycle(
  state: PoolLeaseLifecycleState,
): PoolLeaseLifecycleDecision {
  const hold = (reasonCode: string): PoolLeaseLifecycleDecision => ({
    action: 'hold_for_receipt',
    actor: 'sidecar',
    reasonCode,
  });
  if (state.stopReceipt) {
    const receipt = state.stopReceipt;
    if (
      receipt.poolLeaseRef !== state.poolLeaseRef ||
      receipt.fencingEpoch !== state.fencingEpoch ||
      receipt.stoppedBy !== poolLeaseOwnerActor(state.ownership)
    ) {
      return hold('stop_receipt_mismatch');
    }
    if (state.sessionActive) return hold('stop_receipt_conflicts_active_session');
    return releaseDecision(state.ownership, 'session_stopped_receipt');
  }
  if (state.handoverReceipt) {
    const receipt = state.handoverReceipt;
    if (
      receipt.poolLeaseRef !== state.poolLeaseRef ||
      receipt.fromOwnership !== state.ownership ||
      receipt.toOwnership === receipt.fromOwnership ||
      receipt.previousFencingEpoch !== state.fencingEpoch ||
      receipt.newFencingEpoch <= receipt.previousFencingEpoch
    ) {
      return hold('handover_receipt_mismatch');
    }
    if (state.leaseScope === 'inject_only') {
      return state.attemptSettled
        ? releaseDecision(receipt.toOwnership, 'attempt_settled_inject_only')
        : renewDecision(receipt.toOwnership, 'handover_transferred_renew_duty');
    }
    if (!state.sessionActive) return hold('stop_receipt_required_after_handover');
    return renewDecision(receipt.toOwnership, 'handover_transferred_renew_duty');
  }
  if (state.leaseScope === 'inject_only') {
    return state.attemptSettled
      ? releaseDecision(state.ownership, 'attempt_settled_inject_only')
      : renewDecision(state.ownership, 'attempt_open_inject_only');
  }
  if (state.sessionActive) {
    return renewDecision(state.ownership, 'session_active_renew_duty');
  }
  return hold('stop_or_handover_receipt_required');
}
