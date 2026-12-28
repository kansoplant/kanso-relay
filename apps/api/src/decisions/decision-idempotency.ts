import { EntityManager } from 'typeorm';
import {
  DECISION_LIMITS,
  type CancelDecisionResponse,
  type DecisionOption,
  type ResolveDecisionResponse,
} from '@kanso-relay/shared';
import { CryptoService } from '../crypto/crypto.service';
import {
  DecisionCard,
  DecisionIdempotency,
} from '../database/entities/decision-card.entity';
import type { DecisionPrincipal } from './decision-access';
import { decisionError } from './decision-errors';
import {
  findIdempotency,
  idempotencyKeyHash,
  loadDecisionResponse,
  optionIdHash,
} from './decision-state';

export type DecisionAction = 'resolve' | 'cancel';
export type DecisionResult =
  | ResolveDecisionResponse
  | CancelDecisionResponse;

export interface ParsedDecisionBody {
  optionId?: unknown;
  idempotencyKey?: string;
}

/**
 * Body shape for resolve/cancel. Runs after the thread/access
 * checks so a malformed body cannot probe card existence; the
 * option value itself is validated against the card afterwards
 * (`decision_option_invalid`), while a missing/oversized
 * idempotency key is `decision_validation_failed`.
 */
export function parseDecisionBody(
  action: DecisionAction,
  body: unknown,
): ParsedDecisionBody {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw decisionError(
      'decision_validation_failed',
      'request body must be an object',
    );
  }
  const record = body as Record<string, unknown>;
  const allowed =
    action === 'resolve' ? ['option_id', 'idempotency_key'] : ['idempotency_key'];
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw decisionError('decision_validation_failed', `unknown field ${key}`);
    }
  }
  const key = record.idempotency_key;
  if (
    (action === 'resolve' && key === undefined) ||
    (key !== undefined &&
      (typeof key !== 'string' ||
        key.length === 0 ||
        key.length > DECISION_LIMITS.maxIdempotencyKeyChars))
  ) {
    throw decisionError(
      'decision_validation_failed',
      'idempotency_key is required and must be a non-empty string',
    );
  }
  return {
    optionId: record.option_id,
    idempotencyKey: key as string | undefined,
  };
}

/**
 * Replay/conflict check scoped by principal + card. Same key and
 * same choice returns the original result; same key with a
 * different choice (or action) is `decision_idempotency_conflict`.
 * Only terminal cards can have a record; the caller enforces the
 * retry-window cutoff before this point.
 */
export async function checkDecisionIdempotency(
  manager: EntityManager,
  crypto: CryptoService,
  action: DecisionAction,
  principal: DecisionPrincipal,
  card: DecisionCard,
  parsed: ParsedDecisionBody,
  option?: DecisionOption,
): Promise<DecisionResult | null> {
  if (!parsed.idempotencyKey) return null;
  const existing = await findIdempotency(
    manager,
    card.decisionId,
    principal,
    idempotencyKeyHash(crypto, card.decisionId, parsed.idempotencyKey),
  );
  if (!existing) return null;
  const sameChoice =
    existing.action === action &&
    (action === 'cancel' ||
      existing.optionIdHash ===
        optionIdHash(crypto, card.decisionId, option!.id));
  if (!sameChoice || card.status === 'pending') {
    throw decisionError(
      'decision_idempotency_conflict',
      'idempotency_key was already used with a different choice',
    );
  }
  return originalDecisionResult(manager, crypto, card, existing);
}

export async function originalDecisionResult(
  manager: EntityManager,
  crypto: CryptoService,
  card: DecisionCard,
  record: DecisionIdempotency,
): Promise<DecisionResult> {
  if (record.action === 'cancel') {
    return {
      decision_id: card.decisionId,
      thread_id: card.threadId,
      status: 'cancelled',
      cancelled_at: new Date(record.terminalAt).toISOString(),
      duplicate: true,
    };
  }
  const response = await loadDecisionResponse(manager, crypto, card);
  return {
    decision_id: card.decisionId,
    thread_id: card.threadId,
    status: 'resolved',
    option_id: response.option_id,
    resolved_by: response.resolved_by,
    resolved_at: response.resolved_at,
    response_message_id: card.responseMessageId!,
    duplicate: true,
  };
}

export async function recordDecisionIdempotency(
  manager: EntityManager,
  crypto: CryptoService,
  action: DecisionAction,
  principal: DecisionPrincipal,
  card: DecisionCard,
  parsed: ParsedDecisionBody,
  option: DecisionOption | undefined,
  terminalAt: Date,
  responseMessageId: string | null,
): Promise<void> {
  if (!parsed.idempotencyKey) return;
  const repo = manager.getRepository(DecisionIdempotency);
  await repo.save(
    repo.create({
      decisionId: card.decisionId,
      principalKind: principal.kind,
      principalId: principal.id,
      idempotencyKeyHash: idempotencyKeyHash(
        crypto, card.decisionId, parsed.idempotencyKey,
      ),
      action,
      optionIdHash: option
        ? optionIdHash(crypto, card.decisionId, option.id)
        : null,
      resultStatus: action === 'resolve' ? 'resolved' : 'cancelled',
      responseMessageId,
      terminalAt,
      createdAt: terminalAt,
    }),
  );
}
