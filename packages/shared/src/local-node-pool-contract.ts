import type {
  HomeRef,
  RecipientId,
  RegistrationGeneration,
  RegistrationId,
  SessionGeneration,
} from './local-node-contract';

/**
 * Pool lease contract (appendix §9, delta R6 Pool lifecycle).
 *
 * Pool is the sole owner of eligibility/acquire/activate/renew/release
 * and fencing for an account home. The sidecar only ever asks about
 * the exact home in its registration; it never selects or rotates an
 * account and never reads credentials. This module is pure data and
 * pure decisions: it makes no Pool call. Whether the wire API is
 * check-only or acquire-based stays open, so both modes are named.
 *
 * C2: an `ok` result is never accepted on home + expiry alone. It must
 * carry the current ownership, lease scope, lease reference and
 * fencing epoch, bound to the exact registration, both generations
 * and recipient, and `evaluatePoolLeaseVerdict` compares all of that
 * against the caller's expected current lease. A `pre_intent` check
 * with no expected lease yet only establishes the candidate ownership
 * to fsync into the intent; only a `recheck` whose expected lease
 * matches may proceed toward inject (with admission and the other
 * rechecks, which live in their owning slices).
 *
 * R6 session lease: a `session_processing` lease is renewed for the
 * whole time the session/process is active. Attempt settled and ACK
 * do NOT end the renew duty and do NOT trigger release. Who renews
 * and releases follows ownership: `sidecar_owned` means the sidecar
 * acquired the lease and renews/releases it; `external_owned` means
 * an external owner (e.g. the process launcher) acquired it, renews
 * and releases it, and the sidecar only observes — it must never
 * renew or release a lease it does not own. Ownership changes hands
 * only through a handover receipt with a higher fencing epoch, and a
 * session lease ends only on a stop receipt proving the session
 * stopped (or Pool expiry/fencing); without a receipt the decision
 * is `hold_for_receipt`, never a blind release or a renew of a
 * session that may already be gone.
 */

export const POOL_LEASE_MODES = ['check', 'acquire'] as const;
export type PoolLeaseMode = (typeof POOL_LEASE_MODES)[number];

/** `inject_only` ends with the attempt; `session_processing` with the session. */
export const POOL_LEASE_SCOPES = ['inject_only', 'session_processing'] as const;
export type PoolLeaseScope = (typeof POOL_LEASE_SCOPES)[number];

/** Who acquired the lease and therefore who renews and releases it. */
export const POOL_LEASE_OWNERSHIPS = ['sidecar_owned', 'external_owned'] as const;
export type PoolLeaseOwnership = (typeof POOL_LEASE_OWNERSHIPS)[number];

export const POOL_LEASE_ACTORS = ['sidecar', 'external_owner'] as const;
export type PoolLeaseActor = (typeof POOL_LEASE_ACTORS)[number];

export function poolLeaseOwnerActor(ownership: PoolLeaseOwnership): PoolLeaseActor {
  return ownership === 'sidecar_owned' ? 'sidecar' : 'external_owner';
}

/** What a registration declares it needs from Pool, before any attempt. */
export interface PoolLeaseRequirement {
  mode: PoolLeaseMode;
  leaseScope: PoolLeaseScope;
  ownership: PoolLeaseOwnership;
}

export const POOL_LEASE_CHECK_PURPOSES = ['pre_intent', 'recheck'] as const;
export type PoolLeaseCheckPurpose = (typeof POOL_LEASE_CHECK_PURPOSES)[number];

/**
 * Check request at the local/Pool boundary (`homeRef` never reaches
 * the KANSO server). `expectedPoolLeaseRef`/`expectedFencingEpoch`
 * name the current lease the caller already holds in its journal;
 * both are null only for a `pre_intent` eligibility check before a
 * lease exists, and both are mandatory for `recheck`.
 */
export interface PoolLeaseCheckRequest {
  registrationId: RegistrationId;
  registrationGeneration: RegistrationGeneration;
  sessionGeneration: SessionGeneration;
  recipientId: RecipientId;
  homeRef: HomeRef;
  purpose: PoolLeaseCheckPurpose;
  expectedOwnership: PoolLeaseOwnership;
  expectedLeaseScope: PoolLeaseScope;
  expectedPoolLeaseRef: string | null;
  expectedFencingEpoch: number | null;
}

export type PoolLeaseCheckResult =
  | {
      kind: 'ok';
      registrationId: RegistrationId;
      registrationGeneration: RegistrationGeneration;
      sessionGeneration: SessionGeneration;
      recipientId: RecipientId;
      /** Echo of the checked home; anything else is a mismatch. */
      homeRef: HomeRef;
      ownership: PoolLeaseOwnership;
      leaseScope: PoolLeaseScope;
      /** Lease reference only, never a credential. */
      poolLeaseRef: string;
      /** Pool fencing counter; unrelated to server `routeEpoch`. */
      fencingEpoch: number;
      expiresAtMs: number;
    }
  | {
      kind: 'denied';
      registrationId: RegistrationId;
      homeRef: HomeRef;
      reasonCode: string;
    }
  | {
      kind: 'unknown';
      registrationId: RegistrationId;
      homeRef: HomeRef;
      reasonCode: string;
    };

/**
 * Verdict vocabulary shared by journal and wrapper. `unknown` and
 * `stale` are treated exactly like `denied` for injection purposes:
 * fail closed, never fall back to another home.
 */
export const POOL_LEASE_VERDICTS = ['ok', 'denied', 'unknown', 'stale'] as const;
export type PoolLeaseVerdict = (typeof POOL_LEASE_VERDICTS)[number];

/**
 * Pure verdict evaluation at a point in time (C2). `ok` survives only
 * when the result binds the exact registration, both generations,
 * recipient and home from the request; carries the expected ownership
 * and lease scope; matches the expected current lease reference and
 * fencing epoch whenever the caller holds one (always, on `recheck`);
 * and stays valid for at least `minValidityMs`. Identity or ownership
 * mismatch is `unknown`; a superseded lease/fencing or a lease about
 * to expire is `stale`. Both fail closed.
 */
export function evaluatePoolLeaseVerdict(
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

/** Proof the session/process stopped, issued by the lease owner. */
export interface PoolLeaseStopReceipt {
  poolLeaseRef: string;
  fencingEpoch: number;
  stoppedBy: PoolLeaseActor;
  sessionStoppedAtMs: number;
  receiptRef: string;
}

/**
 * Proof renew/release duty changed hands. The fencing epoch must
 * increase, so a replayed or pre-handover receipt can never reclaim
 * ownership, and the lease reference stays the same lease.
 */
export interface PoolLeaseHandoverReceipt {
  poolLeaseRef: string;
  fromOwnership: PoolLeaseOwnership;
  toOwnership: PoolLeaseOwnership;
  previousFencingEpoch: number;
  newFencingEpoch: number;
  handedOverAtMs: number;
  receiptRef: string;
}

/**
 * Current lease state as persisted in the journal. Receipts carried
 * here are pending/unapplied: once a decision is acted on, the
 * caller persists the new ownership/fencing (handover) or the
 * release (stop) and clears the receipt, so a receipt is never
 * applied twice.
 */
export interface PoolLeaseLifecycleState {
  ownership: PoolLeaseOwnership;
  leaseScope: PoolLeaseScope;
  poolLeaseRef: string;
  fencingEpoch: number;
  /** The session/process the lease covers is still running. */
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
 * observes and the external owner renews/releases. A
 * `session_processing` lease renews while the session is active
 * regardless of attempt settled/ACK, and is released only against a
 * matching stop receipt once the session is inactive; a valid
 * handover receipt moves the renew duty to the new owner. An
 * `inject_only` lease renews while the attempt is open and releases
 * after the attempt settles/aborts. Any receipt that does not match
 * the current lease/fencing/owner holds for reconcile.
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
