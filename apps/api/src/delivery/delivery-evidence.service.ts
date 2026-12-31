import { Inject, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { NotFoundError } from '../common/errors';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import {
  DeliveryAttempt,
  DeliveryEvidenceState,
} from '../database/entities/delivery-attempt.entity';
import { DeliveryEvidenceEvent } from '../database/entities/delivery-evidence-event.entity';
import { AUDIT_LOGGER, IAuditLogger } from '../ports/policy-audit.port';
import { queueBackoffSeconds } from '../queue/queue.types';
import {
  EvidenceActor,
  EvidenceReconciler,
  assertEvidenceActorOwnership,
  assertExactEvidenceBinding,
} from './delivery-evidence-binding';
import { appendDeliveryEvent } from './delivery-events';
import { lockDeliveryAttempt } from './delivery-lock';
import {
  AuthenticatedNode,
  DeliveryError,
  EvidenceKind,
  EvidenceRequest,
  EvidenceResult,
  evidencePayloadHash,
  sha256Hex,
} from './delivery.types';

const KIND_TO_STATE: Record<EvidenceKind, DeliveryEvidenceState> = {
  accepted_to_session: DeliveryEvidenceState.AcceptedToSession,
  refused_before_inject: DeliveryEvidenceState.RefusedBeforeInject,
  failed_definite: DeliveryEvidenceState.FailedDefinite,
  in_doubt_report: DeliveryEvidenceState.InDoubt,
};

/**
 * Receipt/evidence submission (S1 §5). Exact binding only: every
 * field must match the immutable owner binding and the registration's
 * hashed session/thread/account-home refs — content similarity,
 * wake, claim or socket-write milestones never become
 * `accepted_to_session`. Idempotent on evidence_id + canonical
 * payload hash; same id with a different payload is a conflict and
 * never overwrites. Tenant and actor ownership are enforced before
 * any replay success/conflict, so only the owning node or an
 * authorised same-tenant operator can replay recorded evidence.
 * Submitting evidence never injects, wakes or ACKs.
 *
 * Late evidence after the original node is revoked: the revoked
 * node credential stays denied everywhere (guard), so an authorised
 * operator (admin scope) may append the exact same evidence payload
 * to the old attempt via reconcileEvidence. That appends a fact to
 * the historical attempt only — it creates no admission, revives no
 * node/registration, moves no route epoch and grants no inject
 * right to anyone. Exact binding is still checked against the
 * original owner binding, so operator reconcile cannot retarget
 * evidence to another attempt/session.
 */
@Injectable()
export class DeliveryEvidenceService {
  constructor(
    private readonly dataSource: DataSource,
    @Inject(AUDIT_LOGGER) private readonly audit: IAuditLogger,
  ) {}

  /** Owning node appends evidence for its own granted attempt. */
  async submitEvidence(
    node: AuthenticatedNode,
    deliveryId: string,
    attemptId: string,
    req: EvidenceRequest,
  ): Promise<EvidenceResult> {
    return this.appendEvidence(
      { kind: 'node', nodeId: node.nodeId, tenantId: node.tenantId },
      deliveryId,
      attemptId,
      req,
    );
  }

  /**
   * Operator appends late exact evidence to a historical attempt
   * (e.g. original node revoked). Admin authorisation is enforced
   * by the controller guards; this path grants nothing new.
   */
  async reconcileEvidence(
    reconciler: EvidenceReconciler,
    deliveryId: string,
    attemptId: string,
    req: EvidenceRequest,
  ): Promise<EvidenceResult> {
    return this.appendEvidence(
      { kind: 'operator', reconciler },
      deliveryId,
      attemptId,
      req,
    );
  }

  private async appendEvidence(
    actor: EvidenceActor,
    deliveryId: string,
    attemptId: string,
    req: EvidenceRequest,
  ): Promise<EvidenceResult> {
    const tenantId =
      actor.kind === 'node' ? actor.tenantId : actor.reconciler.tenantId;
    const payloadHash = evidencePayloadHash(req);
    return this.dataSource.transaction(async (manager) => {
      const { entry, attempt } = await lockDeliveryAttempt(
        manager,
        deliveryId,
        attemptId,
      );
      if (attempt.tenantId !== tenantId) {
        throw new NotFoundError('Delivery attempt not found');
      }
      // S-A1: ownership/scope before idempotency. An unrelated
      // same-tenant node must not replay (or probe) recorded
      // evidence; operator reconcile stays allowed (admin guard +
      // tenant above), and a revoked node never reaches here.
      assertEvidenceActorOwnership(actor, attempt, req);
      const existing = await manager
        .getRepository(DeliveryEvidenceEvent)
        .findOne({ where: { attemptId: attempt.id, evidenceId: req.evidenceId } });
      if (existing) {
        if (existing.evidencePayloadHash !== payloadHash) {
          throw new DeliveryError(
            'evidence_conflict',
            'evidence_id already recorded with a different payload',
          );
        }
        return this.toResult(
          attempt,
          req.evidenceId,
          existing.serverReceivedAt,
          true,
          existing.actorKind === 'operator' ? 'operator' : 'node',
        );
      }
      if (actor.kind === 'node' && attempt.disposition && attempt.disposition !== 'denied') {
        // A canonical disposition already released this attempt;
        // late contradictory evidence is operator reconcile, never
        // a silent transition out of the released state.
        throw new DeliveryError(
          'evidence_conflict',
          'Attempt already has a canonical disposition; ' +
            'operator reconcile required',
          { disposition: attempt.disposition },
        );
      }
      const registration = await assertExactEvidenceBinding(
        manager,
        actor,
        attempt,
        req,
      );
      const target = KIND_TO_STATE[req.kind];
      this.assertTransition(attempt, req, target);
      const now = new Date();
      const fromState = attempt.evidenceState;
      const supplementary =
        fromState === target &&
        target !== DeliveryEvidenceState.InDoubt;
      if (!supplementary) {
        attempt.evidenceState = target;
        attempt.outcomeCode = req.outcomeDetailCode;
        attempt.outcomeAt = now;
        attempt.version += 1;
        if (
          target === DeliveryEvidenceState.AcceptedToSession ||
          target === DeliveryEvidenceState.RefusedBeforeInject ||
          target === DeliveryEvidenceState.FailedDefinite
        ) {
          attempt.closedAt = now;
        }
        await manager.getRepository(DeliveryAttempt).save(attempt);
        if (
          target === DeliveryEvidenceState.RefusedBeforeInject ||
          target === DeliveryEvidenceState.FailedDefinite
        ) {
          await this.releaseQueueForRetry(manager, entry, attempt, now);
        }
      }
      const event = await appendDeliveryEvent(manager, attempt, {
        eventKind: supplementary ? 'reconcile_fact' : req.kind,
        fromState,
        toState: target,
        actorKind: actor.kind,
        actorId:
          actor.kind === 'node' ? actor.nodeId : actor.reconciler.agentId,
        evidenceId: req.evidenceId,
        evidencePayloadHash: payloadHash,
        providerKind: registration.providerKind,
        providerSessionRefHash: sha256Hex(req.providerSessionRef),
        providerThreadRefHash: req.providerThreadRef
          ? sha256Hex(req.providerThreadRef)
          : null,
        accountHomeIdentityHash: sha256Hex(req.accountHomeIdentity),
        detailCode: req.outcomeDetailCode,
        observedAt: req.observedAt ? new Date(req.observedAt) : null,
        serverReceivedAt: now,
      });
      if (actor.kind === 'operator') {
        await this.audit.log({
          tenantId,
          actor: actor.reconciler.handle,
          actorAgentId: actor.reconciler.agentId,
          action: 'delivery.evidence_reconcile',
          targetType: 'delivery_attempt',
          targetId: attempt.id,
          metadata: {
            deliveryId,
            evidenceId: req.evidenceId,
            kind: req.kind,
            evidenceState: attempt.evidenceState,
            originalNodeId: attempt.nodeId,
          },
        });
      }
      return this.toResult(
        attempt,
        req.evidenceId,
        event.serverReceivedAt,
        false,
        actor.kind,
      );
    });
  }

  private assertTransition(
    attempt: DeliveryAttempt,
    req: EvidenceRequest,
    target: DeliveryEvidenceState,
  ): void {
    const from = attempt.evidenceState;
    if (req.kind === 'accepted_to_session' && req.sideEffect !== 'accepted') {
      throw new DeliveryError(
        'receipt_insufficient',
        'accepted_to_session requires sideEffect=accepted exact receipt',
      );
    }
    if (
      (req.kind === 'refused_before_inject' ||
        req.kind === 'failed_definite') &&
      req.sideEffect !== 'none'
    ) {
      // Without proof of no side effect the honest state is in_doubt.
      throw new DeliveryError(
        'receipt_insufficient',
        'Refused/failed outcome requires proof sideEffect=none; ' +
          'report in_doubt instead',
      );
    }
    const allowed: Record<string, DeliveryEvidenceState[]> = {
      [DeliveryEvidenceState.Admitted]: [
        DeliveryEvidenceState.AcceptedToSession,
        DeliveryEvidenceState.RefusedBeforeInject,
        DeliveryEvidenceState.FailedDefinite,
        DeliveryEvidenceState.InDoubt,
      ],
      [DeliveryEvidenceState.InDoubt]: [
        DeliveryEvidenceState.AcceptedToSession,
        DeliveryEvidenceState.RefusedBeforeInject,
        DeliveryEvidenceState.FailedDefinite,
        DeliveryEvidenceState.InDoubt,
      ],
      // Same-conclusion supplementary facts only; a contradictory
      // conclusion must go through operator reconcile (§5.2).
      [DeliveryEvidenceState.AcceptedToSession]: [
        DeliveryEvidenceState.AcceptedToSession,
      ],
      [DeliveryEvidenceState.RefusedBeforeInject]: [
        DeliveryEvidenceState.RefusedBeforeInject,
      ],
      [DeliveryEvidenceState.FailedDefinite]: [
        DeliveryEvidenceState.FailedDefinite,
      ],
    };
    if (!(allowed[from] ?? []).includes(target)) {
      throw new DeliveryError(
        'evidence_conflict',
        `Evidence ${req.kind} contradicts current state ${from}; ` +
          'operator reconcile required',
        { evidenceState: from },
      );
    }
  }

  /**
   * Proven no-side-effect outcome: the delivery may retry under a
   * new attempt. Only moves the queue entry if it is still claimed
   * under this attempt's lease — evidence after ACK never resurrects
   * a terminal delivery (§3.1).
   */
  private async releaseQueueForRetry(
    manager: EntityManager,
    entry: QueueEntry,
    attempt: DeliveryAttempt,
    now: Date,
  ): Promise<void> {
    const backoff = queueBackoffSeconds(entry.attemptCount);
    await manager.query(
      `UPDATE queue_entries
          SET status = 'pending', batch_id = NULL, claimed_by = NULL,
              claimed_at = NULL, leased_until = NULL,
              next_retry_at = $1::timestamptz + make_interval(secs => $2),
              updated_at = $1
        WHERE id = $3 AND status = 'claimed' AND batch_id = $4`,
      [now, backoff, entry.id, attempt.leaseId],
    );
  }


  private toResult(
    attempt: DeliveryAttempt,
    evidenceId: string,
    serverReceivedAt: Date,
    idempotentReplay: boolean,
    actorKind: 'node' | 'operator',
  ): EvidenceResult {
    return {
      evidenceId,
      attemptId: attempt.id,
      deliveryId: attempt.deliveryId,
      evidenceState: attempt.evidenceState,
      serverReceivedAt: new Date(serverReceivedAt).toISOString(),
      idempotentReplay,
      actorKind,
    };
  }
}
