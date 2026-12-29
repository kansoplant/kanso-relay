// Attempt state derivation, route-outcome mapping and crash recovery
// classification (spec 6.2, 8.2, 8.3).
//
// Core rule: anything ambiguous after inject_started becomes in_doubt and
// is never reinjected. Only a journal that is intact up to
// admission_granted with no inject_started proves "not injected", because
// inject_started is fsynced before the provider submit is called.

import {
  AttemptBinding, AttemptDisposition, JournalRecord, RouteOutcomeKind,
  Transition,
} from './types';
import { RetainedGrant, retainedGrantFromDetail } from './admission';
import { ExpectedPoolLease, expectedLeaseFromDetail } from './pool-lease';

export interface AttemptState {
  commandId: string;
  binding: AttemptBinding;
  transitions: Transition[];
  lastTransition: Transition;
  outcome: RouteOutcomeKind | null;
  /** Disposition awaiting (or having received) canonical confirmation. */
  disposition: AttemptDisposition | null;
  reasonCode: string | null;
  /** Disposition the server has canonically confirmed, if journaled. */
  canonicalDisposition: AttemptDisposition | null;
  /** Disposition on the settled record; set only once truly closed. */
  settledDisposition: AttemptDisposition | null;
  evidenceId: string | null;
  receiptRef: string | null;
  /** Exact admission grant retained from admission_granted, if any. */
  grant: RetainedGrant | null;
  /** Expected Pool lease persisted from intent on, if any. */
  expectedPoolLease: ExpectedPoolLease | null;
  firstTsMs: number;
  lastTsMs: number;
}

export function deriveAttempts(records: JournalRecord[]): Map<string, AttemptState> {
  const attempts = new Map<string, AttemptState>();
  for (const record of records) {
    if (!record.commandId || !record.binding) continue;
    let attempt = attempts.get(record.commandId);
    if (!attempt) {
      attempt = {
        commandId: record.commandId,
        binding: record.binding,
        transitions: [],
        lastTransition: record.transition,
        outcome: null,
        disposition: null,
        reasonCode: null,
        canonicalDisposition: null,
        settledDisposition: null,
        evidenceId: null,
        receiptRef: null,
        grant: null,
        expectedPoolLease: null,
        firstTsMs: record.tsMs,
        lastTsMs: record.tsMs,
      };
      attempts.set(record.commandId, attempt);
    }
    attempt.transitions.push(record.transition);
    attempt.lastTransition = record.transition;
    attempt.lastTsMs = record.tsMs;
    if (typeof record.detail.reasonCode === 'string') {
      attempt.reasonCode = record.detail.reasonCode;
    }
    switch (record.transition) {
      case 'admission_denied':
        attempt.disposition = 'failed_before_effect';
        attempt.reasonCode = 'admission_denied';
        break;
      case 'aborted_before_effect':
        attempt.disposition = 'aborted_before_effect';
        break;
      case 'outcome_recorded':
        if (typeof record.detail.outcome === 'string') {
          attempt.outcome = record.detail.outcome as RouteOutcomeKind;
          attempt.disposition = mapRouteOutcome(attempt.outcome).disposition;
        }
        break;
      case 'reconciled_delivered':
        attempt.disposition = 'delivered';
        break;
      case 'reconciled_not_injected':
        attempt.disposition = 'reconciled_not_injected';
        break;
      case 'canonical_confirmed':
        if (typeof record.detail.disposition === 'string') {
          attempt.canonicalDisposition =
            record.detail.disposition as AttemptDisposition;
        }
        break;
      case 'evidence_reported':
        // Legacy record from before canonical_confirmed existed: it was
        // only written after the server confirmed delivered evidence.
        attempt.canonicalDisposition = 'delivered';
        break;
      case 'settled':
        if (typeof record.detail.disposition === 'string') {
          attempt.settledDisposition =
            record.detail.disposition as AttemptDisposition;
          attempt.disposition ??= attempt.settledDisposition;
        }
        break;
      default:
        break;
    }
    const retained = retainedGrantFromDetail(record.detail);
    if (retained) {
      // Later records repeat admissionId without permission facts;
      // merge so the retained grant never loses its permission.
      attempt.grant = {
        admissionId: retained.admissionId,
        admittedAtMs: retained.admittedAtMs ?? attempt.grant?.admittedAtMs ?? null,
        permission: retained.permission ?? attempt.grant?.permission ?? null,
      };
    }
    const expectedLease = expectedLeaseFromDetail(record.detail);
    if (expectedLease) attempt.expectedPoolLease = expectedLease;
    if (typeof record.detail.evidenceId === 'string') {
      attempt.evidenceId = record.detail.evidenceId;
    }
    if (typeof record.detail.receiptRef === 'string') {
      attempt.receiptRef = record.detail.receiptRef;
    }
  }
  return attempts;
}

/**
 * Only a journaled `settled` record closes an attempt. `settled` is
 * written only after the server canonically confirms the disposition,
 * so admission_denied, aborted_before_effect, a before-accept outcome,
 * a reconcile marker and even canonical_confirmed are all still open:
 * they block the lane and must not be ACKed until settled is durable.
 */
export function isClosed(attempt: AttemptState): boolean {
  return attempt.lastTransition === 'settled';
}

/** A disposition exists but the attempt is not settled/ACKable yet. */
export function isAwaitingCanonicalSettlement(attempt: AttemptState): boolean {
  return !isClosed(attempt) &&
    attempt.disposition !== null &&
    attempt.disposition !== 'in_doubt';
}

export function isInDoubt(attempt: AttemptState): boolean {
  return attempt.lastTransition === 'in_doubt' ||
    (attempt.lastTransition === 'outcome_recorded' &&
      (attempt.outcome === 'ambiguous' || attempt.outcome === 'protocol_mismatch'));
}

/**
 * One recipient / one thread lane: an in_doubt attempt, or any other open
 * attempt, blocks the next inject until it settles or is reconciled
 * (spec 8.3 head-of-line choice for the MVP).
 */
export function laneBlocker(
  attempts: Map<string, AttemptState>,
  exceptCommandId?: string,
): AttemptState | null {
  for (const attempt of attempts.values()) {
    if (attempt.commandId === exceptCommandId) continue;
    if (!isClosed(attempt)) return attempt;
  }
  return null;
}

export interface OutcomeMapping {
  /** Local disposition after recording this outcome. */
  disposition: AttemptDisposition;
  /** A brand-new attempt may be created by the server afterwards. */
  mayRetryAsNewAttempt: boolean;
  /** Reinjecting the same attempt is never allowed, for any outcome. */
  reinjectSameAttempt: false;
}

export function mapRouteOutcome(outcome: RouteOutcomeKind): OutcomeMapping {
  switch (outcome) {
    case 'delivered_evidence':
      return { disposition: 'delivered', mayRetryAsNewAttempt: false, reinjectSameAttempt: false };
    case 'waiting_before_accept':
      return { disposition: 'deferred', mayRetryAsNewAttempt: true, reinjectSameAttempt: false };
    case 'refused_before_accept':
    case 'failed_before_effect':
      return { disposition: 'failed_before_effect', mayRetryAsNewAttempt: true, reinjectSameAttempt: false };
    case 'ambiguous':
    case 'protocol_mismatch':
      return { disposition: 'in_doubt', mayRetryAsNewAttempt: false, reinjectSameAttempt: false };
  }
}

export type RecoveryAction =
  | 'not_started'
  | 'abort_before_effect'
  | 'hold_unknown'
  | 'in_doubt'
  /** Disposition is durable locally; confirm it canonically, then settle. */
  | 'confirm_canonical'
  | 'closed';

export interface RecoveryContext {
  /** A torn tail follows the last valid record of this attempt. */
  tornTailAfter: boolean;
  /** What the server says about admission for this commandId. */
  serverAdmission: 'granted' | 'none' | 'unknown';
  /**
   * Journal continuity as registered with the server: `registered`
   * only when the server holds this journal's anchor (journalId +
   * tail) and it matches, proving the local journal was not replaced
   * or rolled back. Anything else is not proof.
   */
  continuity?: 'registered' | 'unregistered' | 'unknown';
  /**
   * Authoritative server statement about outstanding admissions for
   * this registration: `none` only when the server proves no
   * admission is outstanding. `unknown` is the default and holds.
   */
  authoritativeOutstanding?: 'none' | 'present' | 'unknown';
}

/** Recovery table of spec 8.2, as a pure function. */
export function classifyRecovery(
  attempt: AttemptState | null,
  context: RecoveryContext,
): RecoveryAction {
  if (!attempt) {
    // No local attempt record proves nothing by itself: the journal
    // may have been replaced/rolled back, or an admission may be
    // outstanding server-side for a commandId this journal never saw.
    // `not_started` requires BOTH registered continuity (server holds
    // this journal's anchor, so absence is meaningful) AND an
    // authoritative outstanding=none from the server. A granted
    // admission with no local attempt always holds for reconcile.
    // Unknown anything holds.
    if (context.serverAdmission !== 'granted' &&
        context.continuity === 'registered' &&
        context.authoritativeOutstanding === 'none') {
      return 'not_started';
    }
    return 'hold_unknown';
  }
  if (isClosed(attempt)) return 'closed';
  if (isInDoubt(attempt)) return 'in_doubt';
  // Any durable disposition (delivered/deferred/failed/aborted/denied/
  // reconciled) still needs canonical confirmation before settled,
  // unless canonical_confirmed is already journaled, in which case the
  // resume path settles without re-confirming. Never reinject.
  if (isAwaitingCanonicalSettlement(attempt)) return 'confirm_canonical';
  const seen = new Set(attempt.transitions);
  if (seen.has('inject_started')) return 'in_doubt';
  if (attempt.lastTransition === 'admission_unknown') {
    // Admission outcome was unknown locally; only the server saying it
    // has no admission for this commandId, on an intact journal with no
    // inject_started, proves not-injected.
    return context.serverAdmission === 'none' && !context.tornTailAfter
      ? 'abort_before_effect'
      : 'hold_unknown';
  }
  if (attempt.lastTransition === 'admission_granted') {
    // Intact journal + no inject_started proves not injected; a torn tail
    // after it destroys that proof.
    return context.tornTailAfter ? 'in_doubt' : 'abort_before_effect';
  }
  // intent_prepared only.
  if (context.serverAdmission === 'none' && !context.tornTailAfter) {
    return 'abort_before_effect';
  }
  if (context.serverAdmission === 'granted' && !context.tornTailAfter) {
    return 'abort_before_effect';
  }
  return 'hold_unknown';
}
