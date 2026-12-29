// Canonical settlement: confirm-then-settle, resume, reconcile.
//
// Split from sidecar.ts (ES-22): the router owns intake/gate/submit;
// this module owns everything after a disposition exists. Every
// disposition must be confirmed canonically by the server before
// `settled` is journaled; unknown confirmation leaves the attempt
// canonical_pending and lane-blocking, resumed by re-confirming only,
// never by resubmit. Reconcile exits a hold only with proof, through
// the same gate. All methods assume the caller holds the per-journal
// serialization queue (Sidecar.enqueue).

import {
  AttemptBinding, RouteOutcomeKind, failClosed,
} from './types';
import { Journal } from './journal';
import { serverProjectionOf } from './projections';
import {
  AttemptRunResult, CanonicalConfirmer, ConfirmableDisposition,
} from './sidecar-contract';
import {
  AttemptState, classifyRecovery, isClosed, isInDoubt,
} from './attempt-machine';

export type ReconcileProof =
  | { kind: 'exact_receipt'; evidenceId: string; receiptRef: string }
  | { kind: 'proven_not_injected'; serverConfirmed: boolean };

export class Settlement {
  constructor(
    private readonly journal: Journal,
    private readonly canonical: CanonicalConfirmer,
    private readonly attempts: () => Map<string, AttemptState>,
  ) {}

  /**
   * The canonical gate: settled is journaled only after the server
   * confirms this exact disposition, or after a durable
   * canonical_confirmed record proves it already did. Unknown keeps
   * the attempt open (canonical_pending); the caller must not ACK.
   */
  async confirmAndSettle(
    binding: AttemptBinding,
    disposition: ConfirmableDisposition,
    outcome: RouteOutcomeKind | null,
    evidenceId: string | null,
    receiptRef: string | null,
    reasonCode: string | null,
  ): Promise<AttemptRunResult> {
    const journal = this.journal;
    const attempt = this.attempts().get(binding.commandId);
    if (attempt?.canonicalDisposition) {
      if (attempt.canonicalDisposition !== disposition) {
        failClosed(
          'canonical_disposition_mismatch',
          'journaled canonical confirmation is for a different disposition',
        );
      }
      // Confirmation already durable; settle without re-confirming.
    } else {
      let verdict: 'canonical' | 'unknown';
      try {
        verdict = await this.canonical.confirm({
          binding: serverProjectionOf(binding),
          admissionId: attempt?.grant?.admissionId ?? null,
          disposition, outcome, evidenceId,
          receiptRef, reasonCode,
          journalAnchor: journal.continuityAnchor,
        });
      } catch {
        verdict = 'unknown';
      }
      if (verdict !== 'canonical') {
        return { status: 'canonical_pending', disposition };
      }
      journal.append('canonical_confirmed', binding, binding.commandId, {
        disposition, outcome, evidenceId,
      });
    }
    journal.append('settled', binding, binding.commandId, { disposition });
    return { status: 'settled', disposition };
  }

  async resumeCanonicalLocked(
    commandId: string,
  ): Promise<AttemptRunResult> {
    const attempt = this.attempts().get(commandId);
    if (!attempt) failClosed('attempt_not_found', 'no such attempt in journal');
    if (isClosed(attempt!)) {
      return {
        status: 'settled',
        disposition: attempt!.settledDisposition ?? attempt!.disposition ?? 'settled',
      };
    }
    const action = classifyRecovery(attempt!, {
      tornTailAfter: this.journal.recovery.tornTailBytes > 0,
      serverAdmission: 'unknown',
    });
    if (action !== 'confirm_canonical' || !attempt!.disposition ||
        attempt!.disposition === 'in_doubt') {
      failClosed('attempt_not_confirmable', `attempt recovery action is ${action}`);
    }
    return this.confirmAndSettle(
      attempt!.binding,
      attempt!.disposition as ConfirmableDisposition,
      attempt!.outcome, attempt!.evidenceId, attempt!.receiptRef,
      attempt!.reasonCode,
    );
  }

  async reconcileLocked(
    commandId: string,
    proof:
      | { kind: 'exact_receipt'; evidenceId: string; receiptRef: string }
      | { kind: 'proven_not_injected'; serverConfirmed: boolean },
  ): Promise<AttemptRunResult> {
    const attempt = this.attempts().get(commandId);
    if (!attempt) failClosed('attempt_not_found', 'no such attempt in journal');
    const journal = this.journal;
    if (isClosed(attempt!)) {
      // Idempotent retry of a reconcile that already settled.
      const matches = proof.kind === 'exact_receipt'
        ? attempt!.settledDisposition === 'delivered' &&
          attempt!.evidenceId === proof.evidenceId &&
          attempt!.receiptRef === proof.receiptRef
        : attempt!.settledDisposition === 'reconciled_not_injected';
      if (matches) {
        return {
          status: 'settled',
          disposition: attempt!.settledDisposition as string,
        };
      }
      failClosed('attempt_already_settled', 'attempt is settled with another disposition');
    }
    if (proof.kind === 'proven_not_injected') {
      const action = classifyRecovery(attempt!, {
        tornTailAfter: journal.recovery.tornTailBytes > 0,
        serverAdmission: proof.serverConfirmed ? 'none' : 'unknown',
      });
      if (action !== 'abort_before_effect' || !proof.serverConfirmed) {
        failClosed(
          'reconcile_not_proven',
          'not-injected is not proven for this attempt; keeping it held',
        );
      }
      journal.append('reconciled_not_injected', attempt!.binding, commandId);
      return this.confirmAndSettle(
        attempt!.binding, 'reconciled_not_injected', null, null, null,
        'proven_not_injected',
      );
    }
    if (!isInDoubt(attempt!) && attempt!.lastTransition !== 'admission_unknown') {
      failClosed('attempt_not_in_doubt', 'attempt is not held for reconcile');
    }
    journal.append('outcome_recorded', attempt!.binding, commandId, {
      outcome: 'delivered_evidence',
      evidenceId: proof.evidenceId,
      receiptRef: proof.receiptRef,
      reconciled: true,
    });
    journal.append('reconciled_delivered', attempt!.binding, commandId, {
      evidenceId: proof.evidenceId,
      receiptRef: proof.receiptRef,
    });
    return this.confirmAndSettle(
      attempt!.binding, 'delivered', 'delivered_evidence',
      proof.evidenceId, proof.receiptRef, null,
    );
  }}
