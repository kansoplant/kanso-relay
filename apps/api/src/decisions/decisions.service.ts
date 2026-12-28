import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import {
  decisionRetryWindowEnd,
  decisionTerminalErrorCode,
  type CancelDecisionResponse,
  type DecisionOption,
  type ResolveDecisionResponse,
} from '@kanso-relay/shared';
import { AuditService } from '../audit/audit.service';
import { CryptoService } from '../crypto/crypto.service';
import { DecisionCard } from '../database/entities/decision-card.entity';
import { Thread } from '../database/entities/thread.entity';
import {
  assertDecisionThreadAccess,
  isTenantOwner,
  type DecisionPrincipal,
} from './decision-access';
import { DecisionError, decisionError } from './decision-errors';
import { createDecisionResponseMessage } from './decision-response';
import {
  checkDecisionIdempotency,
  parseDecisionBody,
  recordDecisionIdempotency,
  type DecisionAction,
  type DecisionResult,
  type ParsedDecisionBody,
} from './decision-idempotency';
import {
  auditDecision,
  dbNow,
  insertTombstone,
  loadCardForUpdate,
  loadDecisionRequest,
  loadTombstone,
} from './decision-state';

type Outcome = { value: DecisionResult } | { error: DecisionError };
/** TypeORM UPDATE ... RETURNING yields [rows, count]. */
type Claimed = [{ decision_id: string }[], number];

/**
 * Atomic decision resolve/cancel (spec §4.8). One database
 * transaction per call, checks in contract order: card belongs to
 * the path thread (`decision_not_found`), caller still has thread
 * access (`decision_forbidden`), then option, decider/requester,
 * idempotency replay/conflict, state and expiry by the database
 * clock. The terminal transition is a conditional UPDATE under the
 * card row lock; response message, fanout, idempotency record,
 * tombstone and audit commit or roll back together.
 */
@Injectable()
export class DecisionsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
  ) {}

  async resolve(
    principal: DecisionPrincipal,
    threadId: string,
    decisionId: string,
    body: unknown,
  ): Promise<ResolveDecisionResponse> {
    return this.run('resolve', principal, threadId, decisionId, body) as Promise<ResolveDecisionResponse>;
  }

  async cancel(
    principal: DecisionPrincipal,
    threadId: string,
    decisionId: string,
    body: unknown,
  ): Promise<CancelDecisionResponse> {
    return this.run('cancel', principal, threadId, decisionId, body) as Promise<CancelDecisionResponse>;
  }

  private async run(
    action: DecisionAction,
    principal: DecisionPrincipal,
    threadId: string,
    decisionId: string,
    body: unknown,
  ): Promise<DecisionResult> {
    const outcome = await this.dataSource.transaction((manager) =>
      this.runInTx(manager, action, principal, threadId, decisionId, body),
    );
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }

  private async runInTx(
    manager: EntityManager,
    action: DecisionAction,
    principal: DecisionPrincipal,
    threadId: string,
    decisionId: string,
    body: unknown,
  ): Promise<Outcome> {
    const now = await dbNow(manager);
    const card = await loadCardForUpdate(manager, decisionId);
    const tombstone = card ? null : await loadTombstone(manager, decisionId);
    if (!card && !tombstone) {
      throw decisionError('decision_not_found', 'Decision not found');
    }
    if ((card?.threadId ?? tombstone?.threadId) !== threadId) {
      throw decisionError('decision_not_found', 'Decision not found');
    }
    const thread = await manager.getRepository(Thread).findOne({
      where: { id: threadId },
      lock: { mode: 'pessimistic_read' },
    });
    if (!thread) {
      throw decisionError('decision_not_found', 'Decision not found');
    }
    await this.assertAccess(manager, action, principal, thread, now);
    if (!card) {
      // Artifacts purged after the guarantee; tombstone still
      // answers the terminal code, never decision_not_found.
      throw decisionError(
        decisionTerminalErrorCode(tombstone!.status),
        'Decision is already final',
      );
    }
    if (
      card.status !== 'pending' &&
      card.terminalAt &&
      now > decisionRetryWindowEnd(card.expiresAt, card.terminalAt)
    ) {
      // After the retry window the original result is never
      // replayed, whatever principal/key/option is presented.
      throw decisionError(
        decisionTerminalErrorCode(card.status),
        'Decision is already final',
      );
    }
    const parsed = parseDecisionBody(action, body);
    const request = await loadDecisionRequest(manager, this.crypto, card);
    let option: DecisionOption | undefined;
    if (action === 'resolve') {
      option = request.options.find((o) => o.id === parsed.optionId);
      if (!option) {
        throw decisionError(
          'decision_option_invalid',
          'option_id is not an option of this decision',
        );
      }
      const isDecider = request.deciders.some(
        (d) => d.kind === principal.kind && d.id === principal.id,
      );
      if (!isDecider) {
        throw decisionError('decision_forbidden', 'Decision forbidden');
      }
    } else {
      const isRequester =
        card.requesterKind === principal.kind &&
        card.requesterId === principal.id;
      if (!isRequester && !(await isTenantOwner(manager, thread, principal))) {
        throw decisionError('decision_forbidden', 'Decision forbidden');
      }
    }
    const replay = await checkDecisionIdempotency(
      manager, this.crypto, action, principal, card, parsed, option,
    );
    if (replay) return { value: replay };
    if (card.status !== 'pending') {
      throw decisionError(
        decisionTerminalErrorCode(card.status),
        'Decision is already final',
      );
    }
    if (now >= new Date(card.expiresAt)) {
      await this.expireInTx(manager, card);
      return {
        error: decisionError('decision_expired', 'Decision has expired'),
      };
    }
    return action === 'resolve'
      ? this.resolveInTx(manager, principal, card, request, option!, parsed, now)
      : this.cancelInTx(manager, principal, card, parsed, now);
  }

  private async assertAccess(
    manager: EntityManager,
    action: DecisionAction,
    principal: DecisionPrincipal,
    thread: Thread,
    now: Date,
  ): Promise<void> {
    try {
      await assertDecisionThreadAccess(manager, thread, principal, now);
    } catch (err) {
      // Cancel exception: the tenant Owner may cancel without
      // thread access. Cross-tenant stays decision_not_found.
      if (
        action === 'cancel' &&
        err instanceof DecisionError &&
        err.code === 'decision_forbidden' &&
        (await isTenantOwner(manager, thread, principal))
      ) {
        return;
      }
      throw err;
    }
  }

  private async expireInTx(
    manager: EntityManager,
    card: DecisionCard,
  ): Promise<void> {
    const [rows]: Claimed = await manager.query(
      `UPDATE decision_cards
          SET status = 'expired', terminal_at = expires_at
        WHERE decision_id = $1 AND status = 'pending'
        RETURNING decision_id`,
      [card.decisionId],
    );
    if (rows.length === 0) return;
    card.status = 'expired';
    card.terminalAt = new Date(card.expiresAt);
    await insertTombstone(manager, card, 'expired', card.terminalAt);
    await auditDecision(this.audit, manager, null, 'decision.expire', card);
  }

  private async resolveInTx(
    manager: EntityManager,
    principal: DecisionPrincipal,
    card: DecisionCard,
    request: Awaited<ReturnType<typeof loadDecisionRequest>>,
    option: DecisionOption,
    parsed: ParsedDecisionBody,
    now: Date,
  ): Promise<Outcome> {
    const responseMessageId = randomUUID();
    // Response first: response_message_id has a RESTRICT FK to
    // messages. If the claim then loses (expiry crossed), delete
    // the just-written response + fanout before answering.
    const response = await createDecisionResponseMessage(
      manager,
      this.crypto,
      { card, request, option, principal, responseMessageId, resolvedAt: now },
    );
    const [claimed]: Claimed = await manager.query(
      `UPDATE decision_cards
          SET status = 'resolved', terminal_at = $2,
              response_message_id = $3,
              resolved_by_kind = $4, resolved_by_id = $5
        WHERE decision_id = $1 AND status = 'pending'
          AND expires_at > clock_timestamp()
        RETURNING decision_id`,
      [card.decisionId, now, responseMessageId, principal.kind, principal.id],
    );
    if (claimed.length === 0) {
      await manager.query(
        `DELETE FROM messages WHERE id = ANY($1::uuid[])`,
        [[responseMessageId]],
      );
      return this.claimLost(manager, card);
    }
    card.status = 'resolved';
    card.terminalAt = now;
    card.responseMessageId = responseMessageId;
    card.resolvedByKind = principal.kind;
    card.resolvedById = principal.id;
    await recordDecisionIdempotency(
      manager, this.crypto, 'resolve', principal, card, parsed, option,
      now, responseMessageId,
    );
    await insertTombstone(manager, card, 'resolved', now);
    await auditDecision(
      this.audit, manager, principal, 'decision.resolve', card,
      { responseId: responseMessageId },
    );
    return {
      value: {
        decision_id: card.decisionId,
        thread_id: card.threadId,
        status: 'resolved',
        option_id: response.option_id,
        resolved_by: response.resolved_by,
        resolved_at: response.resolved_at,
        response_message_id: responseMessageId,
        duplicate: false,
      },
    };
  }

  private async cancelInTx(
    manager: EntityManager,
    principal: DecisionPrincipal,
    card: DecisionCard,
    parsed: ParsedDecisionBody,
    now: Date,
  ): Promise<Outcome> {
    const [claimed]: Claimed = await manager.query(
      `UPDATE decision_cards
          SET status = 'cancelled', terminal_at = $2
        WHERE decision_id = $1 AND status = 'pending'
          AND expires_at > clock_timestamp()
        RETURNING decision_id`,
      [card.decisionId, now],
    );
    if (claimed.length === 0) return this.claimLost(manager, card);
    card.status = 'cancelled';
    card.terminalAt = now;
    await recordDecisionIdempotency(
      manager, this.crypto, 'cancel', principal, card, parsed, undefined,
      now, null,
    );
    await insertTombstone(manager, card, 'cancelled', now);
    await auditDecision(
      this.audit, manager, principal, 'decision.cancel', card,
    );
    return {
      value: {
        decision_id: card.decisionId,
        thread_id: card.threadId,
        status: 'cancelled',
        cancelled_at: now.toISOString(),
        duplicate: false,
      },
    };
  }

  /**
   * Conditional claim lost although the row lock was held: expiry
   * crossed between the database-clock read and the claim, or a
   * writer bypassed the lock. Re-read and answer from final state.
   */
  private async claimLost(
    manager: EntityManager,
    card: DecisionCard,
  ): Promise<Outcome> {
    const fresh = await loadCardForUpdate(manager, card.decisionId);
    if (fresh && fresh.status === 'pending') {
      await this.expireInTx(manager, fresh);
      return {
        error: decisionError('decision_expired', 'Decision has expired'),
      };
    }
    const status = fresh?.status ?? card.status;
    throw decisionError(
      decisionTerminalErrorCode(
        status === 'pending' ? 'expired' : status,
      ),
      'Decision is already final',
    );
  }
}
