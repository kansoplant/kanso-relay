// Thin router for one attempt, in the locked order of spec 6.1:
//   Pool pre_intent check -> intent_prepared fsync (expected lease
//   persisted) -> server admission (exact grant + injectPermission
//   retained) -> admission_* fsync -> pre-submit gate (Pool recheck
//   against expected lease, local model/policy/process/thread/idle/
//   integrity preflight, fresh current-permission recheck last, then
//   synchronous expiry re-validation) -> inject_started fsync ->
//   one-shot SubmitPermit -> exactly one submit -> outcome_recorded
//   fsync -> server canonical confirmation -> canonical_confirmed
//   fsync -> settled fsync -> only then return the disposition; only
//   then may the caller ACK. Gate failure is provably before effect:
//   zero submits, abort through the canonical gate.
//
// Canonical gate (J1): EVERY disposition -- delivered, deferred,
// failed_before_effect (incl. admission denied), aborted_before_effect,
// reconciled_not_injected -- must be confirmed canonically by the
// server before settled is journaled. Unknown confirmation leaves the
// attempt canonical_pending, blocking the lane, resumed by
// re-confirming only (resumeCanonical), never by resubmit. Ambiguous
// outcomes become in_doubt: never settled, never ACKed, never reinjected.
//
// Concurrency (X1): mutating operations on one journal are serialized
// through a shared queue and concurrent calls for the same commandId
// with the same binding coalesce onto one in-flight run, so two
// concurrent calls can never submit twice; the same commandId with a
// different binding fails closed. State is keyed by Journal instance,
// so Sidecar instances sharing a journal cannot race; separate
// processes are stopped by the journal single-writer lock.
//
// Admission/canonical contracts are injected (open point O1); the
// server must make them idempotent per commandId and reject a
// regressed/divergent journal anchor or commandId reuse.

import {
  AttemptBinding, SidecarError, failClosed,
} from './types';
import { assertBindingMatchesRegistration } from './registration';
import {
  ExpectedPoolLease, assertPoolLeaseOk, expectedLeaseDetail,
  expectedLeaseOf,
} from './pool-lease';
import {
  AdmissionResult, admissionRequestOf, grantDetail,
  grantIntakeRejectionReason,
} from './admission';
import { poolCheckRequest, runPreSubmitGate } from './pre-submit-gate';
import { mintSubmitPermit } from './submit-permit';
import { bindingFingerprint } from './projections';
import { Journal } from './journal';
import { canonicalJson } from './journal-record';
import {
  AttemptRunResult, SidecarDeps, SubmitResult,
} from './sidecar-contract';

export type {
  AdmissionClient, AdmissionGrant, AdmissionRequest, AdmissionResult,
  AttemptRunResult, CanonicalConfirmationRequest, CanonicalConfirmer,
  ConfirmableDisposition, InjectPermission, PermissionRecheckRequest,
  PreflightChecker, PreflightObservation, PreflightRequest, SidecarDeps,
  SubmitPermit, SubmitResult, SubmitRoute,
} from './sidecar-contract';
import {
  AttemptState, deriveAttempts, isInDoubt, laneBlocker, mapRouteOutcome,
} from './attempt-machine';
import { ReconcileProof, Settlement } from './settlement';

interface SharedSidecarState {
  tail: Promise<void>;
  inFlight: Map<string, {
    fingerprint: string;
    promise: Promise<AttemptRunResult>;
  }>;
}

const sharedByJournal = new WeakMap<Journal, SharedSidecarState>();

function sharedState(journal: Journal): SharedSidecarState {
  let state = sharedByJournal.get(journal);
  if (!state) {
    state = { tail: Promise.resolve(), inFlight: new Map() };
    sharedByJournal.set(journal, state);
  }
  return state;
}

export class Sidecar {
  private readonly deps: SidecarDeps;
  private readonly settlement: Settlement;

  constructor(deps: SidecarDeps) {
    // Defensive copies against caller mutation during a run.
    this.deps = {
      ...deps,
      registration: {
        ...deps.registration,
        poolLeaseRequirement: { ...deps.registration.poolLeaseRequirement },
      },
    };
    this.settlement = new Settlement(
      deps.journal, deps.canonical, () => this.attempts(),
    );
  }

  private now(): number {
    return (this.deps.nowMs ?? Date.now)();
  }

  private async poolPreIntent(
    binding: AttemptBinding,
  ): Promise<ExpectedPoolLease> {
    const ok = await assertPoolLeaseOk(
      this.deps.pool,
      poolCheckRequest(binding, this.deps.registration, 'pre_intent', null),
      this.now(),
      this.deps.minLeaseValidityMs ?? 5_000,
    );
    return expectedLeaseOf(ok);
  }

  attempts(): Map<string, AttemptState> {
    return deriveAttempts([...this.deps.journal.allRecords]);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const state = sharedState(this.deps.journal);
    const run = state.tail.then(operation, operation);
    state.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  runAttempt(input: AttemptBinding): Promise<AttemptRunResult> {
    const binding = { ...input };
    const state = sharedState(this.deps.journal);
    const fingerprint = canonicalJson({
      binding,
      registrationId: this.deps.registration.registrationId,
      registrationGeneration: this.deps.registration.registrationGeneration,
    });
    const existing = state.inFlight.get(binding.commandId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.reject(new SidecarError(
          'command_id_conflict',
          'commandId is already in flight with a different binding',
        ));
      }
      // Concurrent duplicate of the same command: join the one run.
      return existing.promise;
    }
    const promise = this.enqueue(() => this.runAttemptLocked(binding));
    state.inFlight.set(binding.commandId, { fingerprint, promise });
    const cleanup = (): void => {
      if (state.inFlight.get(binding.commandId)?.promise === promise) {
        state.inFlight.delete(binding.commandId);
      }
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  private async runAttemptLocked(
    binding: AttemptBinding,
  ): Promise<AttemptRunResult> {
    const { registration, journal } = this.deps;
    if (!registration.enabled) {
      failClosed('registration_disabled', 'intake is disabled for this registration');
    }
    assertBindingMatchesRegistration(binding, registration);
    const attempts = this.attempts();
    if (attempts.has(binding.commandId)) {
      // Same attempt again (restart / response-lost): never a second
      // commandId, never a reinject. Caller resumes/reconciles instead.
      failClosed('attempt_already_journaled', 'commandId already exists in journal');
    }
    const blocker = laneBlocker(attempts);
    if (blocker) {
      failClosed(
        isInDoubt(blocker) ? 'lane_blocked_in_doubt' : 'lane_blocked_open_attempt',
        'an earlier attempt on this lane is not settled',
      );
    }
    // Candidate lease from the pre_intent check is fsynced into the
    // intent; the gate recheck must match it exactly (C2).
    const expectedLease = await this.poolPreIntent(binding);
    journal.append('intent_prepared', binding, binding.commandId, {
      ...expectedLeaseDetail(expectedLease),
      bindingFingerprint: bindingFingerprint(binding),
    });
    let admission: AdmissionResult;
    try {
      admission = await this.deps.admission.requestAdmission(
        admissionRequestOf(binding, journal.continuityAnchor),
      );
    } catch {
      admission = { kind: 'unknown', reasonCode: 'admission_unreachable' };
    }
    if (admission.kind === 'denied') {
      journal.append('admission_denied', binding, binding.commandId, {
        reasonCode: admission.reasonCode,
      });
      return this.settlement.confirmAndSettle(
        binding, 'failed_before_effect', null, null, null, 'admission_denied',
      );
    }
    const intakeRejection = admission.kind === 'granted'
      ? grantIntakeRejectionReason(admission.grant, binding)
      : null;
    if (admission.kind !== 'granted' || intakeRejection !== null) {
      // Unknown, or a grant that is malformed or not for this exact
      // attempt: the server may hold a grant we cannot safely use.
      // Hold, never inject on a mismatched or malformed grant.
      journal.append('admission_unknown', binding, binding.commandId, {
        reasonCode: intakeRejection ??
          (admission.kind === 'granted'
            ? 'admission_grant_malformed' : admission.reasonCode),
      });
      return { status: 'hold_unknown' };
    }
    const grant = admission.grant;
    journal.append('admission_granted', binding, binding.commandId, {
      ...grantDetail(grant),
      ...expectedLeaseDetail(expectedLease),
    });

    const gate = await runPreSubmitGate({
      binding,
      registration,
      grant,
      expectedLease,
      journalAnchor: journal.continuityAnchor,
      deps: {
        pool: this.deps.pool,
        admission: this.deps.admission,
        preflight: this.deps.preflight,
        nowMs: () => this.now(),
        minLeaseValidityMs: this.deps.minLeaseValidityMs ?? 5_000,
        minPermissionValidityMs: this.deps.minPermissionValidityMs ?? 5_000,
        preflightMaxAgeMs: this.deps.preflightMaxAgeMs ?? 5_000,
      },
    });
    if (!gate.ok) {
      // Provably before inject (zero submits): abort canonically.
      journal.append('aborted_before_effect', binding, binding.commandId, {
        reasonCode: gate.reasonCode,
        admissionId: grant.admissionId,
        ...expectedLeaseDetail(expectedLease),
      });
      return this.settlement.confirmAndSettle(
        binding, 'aborted_before_effect', null, null, null, gate.reasonCode,
      );
    }

    const injectStarted = journal.append(
      'inject_started', binding, binding.commandId, {
        admissionId: grant.admissionId,
        permissionValidUntilMs: gate.permissionValidUntilMs,
        bindingFingerprint: bindingFingerprint(binding),
        ...expectedLeaseDetail(gate.expectedLease),
      },
    );
    // Permit exists only now that inject_started is durable; submit
    // immediately, with no await between gate exit and this call.
    const permit = mintSubmitPermit({
      binding,
      admissionId: grant.admissionId,
      injectStarted,
      expectedLease: gate.expectedLease,
      permissionValidUntilMs: gate.permissionValidUntilMs,
    });
    let result: SubmitResult;
    try {
      result = await this.deps.route.submit(permit, { ...binding });
    } catch {
      result = { outcome: 'ambiguous', reasonCode: 'submit_exception' };
    }
    return this.recordOutcome(binding, result);
  }

  private async recordOutcome(
    binding: AttemptBinding,
    result: SubmitResult,
  ): Promise<AttemptRunResult> {
    const { journal } = this.deps;
    let outcome = result.outcome;
    // Delivered without an exact evidence id is ambiguous (spec 7.3).
    if (outcome === 'delivered_evidence' && !result.evidenceId) {
      outcome = 'ambiguous';
    }
    const mapping = mapRouteOutcome(outcome);
    journal.append('outcome_recorded', binding, binding.commandId, {
      outcome,
      evidenceId: result.evidenceId ?? null,
      receiptRef: result.receiptRef ?? null,
      reasonCode: result.reasonCode ?? null,
    });
    if (mapping.disposition === 'in_doubt') {
      journal.append('in_doubt', binding, binding.commandId, { outcome });
      return { status: 'in_doubt' };
    }
    return this.settlement.confirmAndSettle(
      binding, mapping.disposition, outcome,
      result.evidenceId ?? null, result.receiptRef ?? null,
      result.reasonCode ?? null,
    );
  }
  /** Retry canonical confirmation only; settled returns settled again. */
  resumeCanonical(commandId: string): Promise<AttemptRunResult> {
    return this.enqueue(() => this.settlement.resumeCanonicalLocked(commandId));
  }

  /** Backwards-compatible name; confirmation now covers all dispositions. */
  resumeEvidence(commandId: string): Promise<AttemptRunResult> {
    return this.resumeCanonical(commandId);
  }

  /** Exit a held attempt only with proof (spec 8.3), via canonical gate. */
  reconcileInDoubt(
    commandId: string,
    proof: ReconcileProof,
  ): Promise<AttemptRunResult> {
    return this.enqueue(() => this.settlement.reconcileLocked(commandId, proof));
  }
}
