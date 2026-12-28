import { EntityManager } from 'typeorm';
import {
  decisionPartsOf,
  type DecisionRequestData,
  type DecisionResponseData,
} from '@kanso-relay/shared';
import { AuditService } from '../audit/audit.service';
import { CryptoService } from '../crypto/crypto.service';
import {
  DecisionCard,
  DecisionIdempotency,
  DecisionTombstone,
} from '../database/entities/decision-card.entity';
import { Message } from '../database/entities/message.entity';
import { projectStoredMessageContent } from '../messaging/message-content';
import type { DecisionPrincipal } from './decision-access';

/** Database clock: the only clock expiry decisions may use. */
export async function dbNow(manager: EntityManager): Promise<Date> {
  const rows: { now: Date | string }[] = await manager.query(
    `SELECT clock_timestamp() AS now`,
  );
  return new Date(rows[0].now);
}

interface CardRow {
  decision_id: string;
  tenant_id: string;
  thread_id: string;
  request_message_id: string;
  response_message_id: string | null;
  requester_kind: 'human' | 'agent';
  requester_id: string;
  status: DecisionCard['status'];
  created_at: Date | string;
  expires_at: Date | string;
  terminal_at: Date | string | null;
  resolved_by_kind: 'human' | 'agent' | null;
  resolved_by_id: string | null;
  artifact_guarantee_until: Date | string;
}

function toCard(row: CardRow): DecisionCard {
  return Object.assign(new DecisionCard(), {
    decisionId: row.decision_id,
    tenantId: row.tenant_id,
    threadId: row.thread_id,
    requestMessageId: row.request_message_id,
    responseMessageId: row.response_message_id,
    requesterKind: row.requester_kind,
    requesterId: row.requester_id,
    status: row.status,
    createdAt: new Date(row.created_at),
    expiresAt: new Date(row.expires_at),
    terminalAt: row.terminal_at ? new Date(row.terminal_at) : null,
    resolvedByKind: row.resolved_by_kind,
    resolvedById: row.resolved_by_id,
    artifactGuaranteeUntil: new Date(row.artifact_guarantee_until),
  });
}

/**
 * Load and row-lock the card. Concurrent resolve/cancel/retention
 * transactions serialise on this lock; the loser then observes the
 * winner's committed terminal state (READ COMMITTED) and answers
 * replay/conflict/terminal instead of deciding twice.
 */
export async function loadCardForUpdate(
  manager: EntityManager,
  decisionId: string,
): Promise<DecisionCard | null> {
  const rows: CardRow[] = await manager.query(
    `SELECT * FROM decision_cards WHERE decision_id = $1 FOR UPDATE`,
    [decisionId],
  );
  return rows[0] ? toCard(rows[0]) : null;
}

export async function loadTombstone(
  manager: EntityManager,
  decisionId: string,
): Promise<DecisionTombstone | null> {
  return manager
    .getRepository(DecisionTombstone)
    .findOne({ where: { decisionId } });
}

function decryptParts(
  crypto: CryptoService,
  message: Message,
) {
  const plaintext = crypto.decrypt(
    message.contentCiphertext,
    message.contentNonce,
    message.encryptionKeyId,
  );
  return projectStoredMessageContent(message, plaintext).parts;
}

/** Immutable options/deciders, read from the encrypted request. */
export async function loadDecisionRequest(
  manager: EntityManager,
  crypto: CryptoService,
  card: DecisionCard,
): Promise<DecisionRequestData> {
  const message = await manager.getRepository(Message).findOne({
    where: { id: card.requestMessageId },
    lock: { mode: 'pessimistic_read' },
  });
  if (!message) throw new Error('decision request artifact missing');
  const request = decisionPartsOf(decryptParts(crypto, message)).request;
  if (!request || request.decision_id !== card.decisionId) {
    throw new Error('decision request artifact corrupt');
  }
  return request;
}

export async function loadDecisionResponse(
  manager: EntityManager,
  crypto: CryptoService,
  card: DecisionCard,
): Promise<DecisionResponseData> {
  if (!card.responseMessageId) {
    throw new Error('decision response artifact missing');
  }
  const message = await manager.getRepository(Message).findOne({
    where: { id: card.responseMessageId },
  });
  if (!message) throw new Error('decision response artifact missing');
  const response = decisionPartsOf(decryptParts(crypto, message)).response;
  if (!response || response.decision_id !== card.decisionId) {
    throw new Error('decision response artifact corrupt');
  }
  return response;
}

export function idempotencyKeyHash(
  crypto: CryptoService,
  decisionId: string,
  key: string,
): string {
  return crypto.hmacHex(`decision-idempotency:${decisionId}:${key}`);
}

export function optionIdHash(
  crypto: CryptoService,
  decisionId: string,
  optionId: string,
): string {
  return crypto.hmacHex(`decision-option:${decisionId}:${optionId}`);
}

export async function findIdempotency(
  manager: EntityManager,
  decisionId: string,
  principal: DecisionPrincipal,
  keyHash: string,
): Promise<DecisionIdempotency | null> {
  return manager.getRepository(DecisionIdempotency).findOne({
    where: {
      decisionId,
      principalKind: principal.kind,
      principalId: principal.id,
      idempotencyKeyHash: keyHash,
    },
  });
}

export async function insertTombstone(
  manager: EntityManager,
  card: DecisionCard,
  status: DecisionTombstone['status'],
  terminalAt: Date,
): Promise<void> {
  await manager.query(
    `INSERT INTO decision_tombstones
       (decision_id, thread_id, status, created_at, expires_at,
        terminal_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (decision_id) DO NOTHING`,
    [
      card.decisionId, card.threadId, status, card.createdAt,
      card.expiresAt, terminalAt,
    ],
  );
}

/** Metadata-only audit inside the caller's transaction. */
export async function auditDecision(
  audit: AuditService,
  manager: EntityManager,
  principal: DecisionPrincipal | null,
  action: string,
  card: DecisionCard,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await audit.record(
    {
      tenantId: card.tenantId,
      actor: principal
        ? principal.kind === 'agent'
          ? (principal.handle ?? principal.id)
          : `human:${principal.id}`
        : 'system',
      actorAgentId:
        principal?.kind === 'agent' ? principal.id : null,
      action,
      targetType: 'decision',
      targetId: card.decisionId,
      metadata: {
        decisionId: card.decisionId,
        threadId: card.threadId,
        status: card.status,
        ...extra,
      },
    },
    manager,
  );
}
