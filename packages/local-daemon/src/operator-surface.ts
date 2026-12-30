// Minimal operator surface contract (packet 4D): status, stop /
// disable, health reason codes, held/in-doubt metadata, reconcile
// by receipt, and route rollback. This is a contract + pure
// builders over journal records; wiring it to a CLI/service control
// channel belongs to the entrypoint workstream.
//
// Hard rules baked into the types:
// - There is NO force-resend action. An in_doubt or held attempt
//   exits only via exact-receipt reconcile or a proven
//   not-injected classification confirmed by the server, still
//   through the canonical gate. Operator assertion alone refuses.
// - Stop/disable stops new claims first and lets the current
//   attempt reach a safe boundary or a journaled hold; it never
//   kills mid-submit without a journal hold.
// - Rollback of the route is refused while admitted / in_doubt /
//   ack_unknown / canonical-pending attempts are unresolved.
// - Metadata only: no payload, token, absolute path, home/thread
//   reference or payload digest ever appears here.

import {
  AttemptState, deriveAttempts, isAwaitingCanonicalSettlement,
  isClosed, isInDoubt,
} from './attempt-machine';
import { DurabilityCapabilities } from './durability-contract';
import { JournalRecord, Transition } from './types';

export type OperatorAction =
  | 'status'
  | 'stop'
  | 'disable'
  | 'health'
  | 'list_held'
  | 'reconcile_receipt'
  | 'reconcile_proven_not_injected'
  | 'rollback_route';

/** Every action the surface may ever offer. No force-resend exists. */
export const OPERATOR_ACTIONS: readonly OperatorAction[] = [
  'status',
  'stop',
  'disable',
  'health',
  'list_held',
  'reconcile_receipt',
  'reconcile_proven_not_injected',
  'rollback_route',
] as const;

export type OperatorState =
  | 'disabled'
  | 'ready'
  | 'held'
  | 'in_doubt'
  | 'canonical_pending'
  | 'native_unavailable';

export interface HeldAttemptMetadata {
  commandId: string;
  lastTransition: Transition;
  disposition: string | null;
  reasonCode: string | null;
  ageMs: number;
  /** True while this attempt blocks its recipient/thread lane. */
  laneBlocked: boolean;
}

export interface OperatorStatus {
  state: OperatorState;
  reasonCodes: string[];
  registrationGeneration: number;
  routeKind: string;
  attemptsOpen: number;
  held: HeldAttemptMetadata[];
  inDoubt: HeldAttemptMetadata[];
  canonicalPending: number;
  oldestInDoubtAgeMs: number | null;
  durability: {
    platform: string;
    nativeAvailable: boolean;
    powerLossDurability: string;
    namespacePersistence: string;
    guaranteeScope: string;
  };
  allowedActions: OperatorAction[];
}

function metadata(attempt: AttemptState, nowMs: number): HeldAttemptMetadata {
  return {
    commandId: attempt.commandId,
    lastTransition: attempt.lastTransition,
    disposition: attempt.disposition,
    reasonCode: attempt.reasonCode,
    ageMs: Math.max(0, nowMs - attempt.firstTsMs),
    laneBlocked: !isClosed(attempt),
  };
}

export function buildOperatorStatus(input: {
  enabled: boolean;
  registrationGeneration: number;
  routeKind: string;
  records: readonly JournalRecord[];
  durability: DurabilityCapabilities;
  nowMs: number;
}): OperatorStatus {
  const attempts = [...deriveAttempts([...input.records]).values()];
  const open = attempts.filter((a) => !isClosed(a));
  const inDoubt = open.filter(isInDoubt);
  const canonicalPending = open.filter(isAwaitingCanonicalSettlement);
  const held = open.filter((a) => !isInDoubt(a));

  const reasonCodes: string[] = [];
  if (!input.enabled) reasonCodes.push('registration_disabled');
  if (!input.durability.nativeAvailable) reasonCodes.push('native_unavailable');
  if (inDoubt.length > 0) reasonCodes.push('lane_blocked_in_doubt');
  if (canonicalPending.length > 0) {
    reasonCodes.push('canonical_confirmation_pending');
  }
  if (held.length > 0) reasonCodes.push('attempts_held');

  const state: OperatorState = !input.enabled
    ? 'disabled'
    : !input.durability.nativeAvailable
      ? 'native_unavailable'
      : inDoubt.length > 0
        ? 'in_doubt'
        : canonicalPending.length > 0
          ? 'canonical_pending'
          : held.length > 0
            ? 'held'
            : 'ready';

  const allowedActions: OperatorAction[] = [
    'status', 'health', 'list_held', 'stop', 'disable',
  ];
  if (inDoubt.length > 0 || held.length > 0) {
    allowedActions.push(
      'reconcile_receipt', 'reconcile_proven_not_injected',
    );
  }
  if (evaluateRollbackPreconditions({
    records: input.records, daemonStopped: !input.enabled,
  }).allowed) {
    allowedActions.push('rollback_route');
  }

  return {
    state,
    reasonCodes,
    registrationGeneration: input.registrationGeneration,
    routeKind: input.routeKind,
    attemptsOpen: open.length,
    held: held.map((a) => metadata(a, input.nowMs)),
    inDoubt: inDoubt.map((a) => metadata(a, input.nowMs)),
    canonicalPending: canonicalPending.length,
    oldestInDoubtAgeMs: inDoubt.length === 0
      ? null
      : input.nowMs - Math.min(...inDoubt.map((a) => a.firstTsMs)),
    durability: {
      platform: input.durability.platform,
      nativeAvailable: input.durability.nativeAvailable,
      powerLossDurability: input.durability.powerLossDurability,
      namespacePersistence: input.durability.namespacePersistence,
      guaranteeScope: input.durability.guaranteeScope,
    },
    allowedActions,
  };
}

/**
 * Stop semantics: stop claiming new work first; the current attempt
 * finishes to a safe boundary or is journaled as a hold. Killing
 * mid-submit without a journal hold is never an operator action.
 */
export interface StopPlan {
  stopNewClaimsFirst: true;
  currentAttempt: 'finish_to_safe_boundary' | 'journal_hold';
  killMidSubmitWithoutHold: false;
}

export function planStop(currentAttemptInFlight: boolean): StopPlan {
  return {
    stopNewClaimsFirst: true,
    currentAttempt: currentAttemptInFlight
      ? 'finish_to_safe_boundary'
      : 'journal_hold',
    killMidSubmitWithoutHold: false,
  };
}

export type ReconcileEvidenceKind =
  | 'exact_receipt'
  | 'proven_not_injected'
  | 'operator_assertion';

export interface ReconcileVerdict {
  allowed: boolean;
  reasonCode: string;
  /** Reconcile never resubmits, whatever the evidence. */
  mayFreshSubmit: false;
}

/**
 * A held/in-doubt attempt may be reconciled only by an exact
 * receipt match or a proven not-injected classification confirmed
 * by the server. An operator saying "it probably did not send"
 * is not evidence and refuses.
 */
export function evaluateReconcileRequest(input: {
  attempt: AttemptState | null;
  evidenceKind: ReconcileEvidenceKind;
  serverConfirmed: boolean;
}): ReconcileVerdict {
  if (!input.attempt || isClosed(input.attempt)) {
    return {
      allowed: false,
      reasonCode: 'attempt_not_held',
      mayFreshSubmit: false,
    };
  }
  if (input.evidenceKind === 'operator_assertion') {
    return {
      allowed: false,
      reasonCode: 'operator_assertion_not_evidence',
      mayFreshSubmit: false,
    };
  }
  if (!input.serverConfirmed) {
    return {
      allowed: false,
      reasonCode: 'server_confirmation_required',
      mayFreshSubmit: false,
    };
  }
  return {
    allowed: true,
    reasonCode: input.evidenceKind === 'exact_receipt'
      ? 'reconcile_by_exact_receipt'
      : 'reconcile_proven_not_injected',
    mayFreshSubmit: false,
  };
}

export interface RollbackVerdict {
  allowed: boolean;
  blockers: string[];
}

/**
 * Route rollback (e.g. back to legacy) only after the daemon has
 * stopped claiming and no admitted / in_doubt / canonical-pending
 * attempt is unresolved. Expiry or lease release never proves
 * non-submission, so unresolved attempts block, full stop.
 */
export function evaluateRollbackPreconditions(input: {
  records: readonly JournalRecord[];
  daemonStopped: boolean;
}): RollbackVerdict {
  const blockers: string[] = [];
  if (!input.daemonStopped) blockers.push('daemon_not_stopped');
  const attempts = [...deriveAttempts([...input.records]).values()];
  for (const attempt of attempts) {
    if (isClosed(attempt)) continue;
    if (isInDoubt(attempt)) {
      blockers.push(`in_doubt_unresolved:${attempt.commandId}`);
    } else if (isAwaitingCanonicalSettlement(attempt)) {
      blockers.push(`canonical_pending:${attempt.commandId}`);
    } else {
      blockers.push(`attempt_unresolved:${attempt.commandId}`);
    }
  }
  return { allowed: blockers.length === 0, blockers };
}
