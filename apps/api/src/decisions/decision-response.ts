import { randomUUID } from 'node:crypto';
import { EntityManager } from 'typeorm';
import {
  canonicalJson,
  decisionArtifactGuaranteeUntil,
  utf8ByteLength,
  validateMessageEnvelope,
  type DecisionOption,
  type DecisionRequestData,
  type DecisionResponseData,
} from '@kanso-relay/shared';
import { CryptoService } from '../crypto/crypto.service';
import { DecisionCard } from '../database/entities/decision-card.entity';
import {
  Message,
  MessageContentFormat,
  MessageStatus,
} from '../database/entities/message.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import type { DecisionPrincipal } from './decision-access';
import { assertEnqueueAllowed } from '../queue/mailbox-fence';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CreateResponseInput {
  card: DecisionCard;
  request: DecisionRequestData;
  option: DecisionOption;
  principal: DecisionPrincipal;
  responseMessageId: string;
  resolvedAt: Date;
}

/**
 * Create the official `decision_response` canonical message and its
 * queue fanout inside the resolve transaction. The resolver is the
 * sender principal; every other current thread member receives it,
 * agent members via queue entries (claim/ACK as usual), humans via
 * the shared timeline. Allowlist send policy is not re-applied:
 * this is the system answer inside a thread the requester already
 * opened, not a new outbound message the resolver chose to send.
 */
export async function createDecisionResponseMessage(
  manager: EntityManager,
  crypto: CryptoService,
  input: CreateResponseInput,
): Promise<DecisionResponseData> {
  const { card, request, option, principal } = input;
  const response: DecisionResponseData = {
    kind: 'decision_response',
    schema_version: 1,
    decision_id: card.decisionId,
    option_id: option.id,
    resolved_by: {
      kind: principal.kind,
      id: principal.id,
      ...(principal.displayName
        ? { display_name: principal.displayName }
        : {}),
    },
    resolved_at: input.resolvedAt.toISOString(),
    ...(request.correlation_id
      ? { correlation_id: request.correlation_id }
      : {}),
  };
  const correlationId =
    request.correlation_id && UUID_RE.test(request.correlation_id)
      ? request.correlation_id.toLowerCase()
      : null;
  const envelope = validateMessageEnvelope(
    {
      schemaVersion: 1,
      messageId: input.responseMessageId,
      threadId: card.threadId,
      senderAgentId: principal.kind === 'agent' ? principal.id : null,
      ...(principal.kind === 'human'
        ? {
            senderPrincipalKind: 'human' as const,
            senderHumanUserId: principal.id,
          }
        : {}),
      createdAt: input.resolvedAt.toISOString(),
      parts: [
        { type: 'text', text: `Selected: ${option.label}` },
        { type: 'data', data: response },
      ],
      ...(correlationId ? { correlationId } : {}),
      replyToMessageId: card.requestMessageId,
    },
    { allowDecisionResponse: true },
  );
  const plaintext = canonicalJson(envelope);
  const encrypted = crypto.encrypt(plaintext);
  const members = await manager
    .getRepository(ThreadMember)
    .find({ where: { threadId: card.threadId } });
  const recipientAgentIds = members
    .filter(
      (m) =>
        m.agentId &&
        !(principal.kind === 'agent' && m.agentId === principal.id),
    )
    .map((m) => m.agentId as string);
  // Mailbox fence gate (ADR-0044): a decision response is an
  // enqueue like any send; under an active fence it is not the
  // allowed send, so resolve rolls back and can retry after
  // explicit release instead of breaking the empty-mailbox proof.
  const responseKey = randomUUID();
  if (recipientAgentIds.length > 0) {
    await assertEnqueueAllowed(manager, {
      tenantId: card.tenantId,
      recipientAgentIds,
      senderAgentId: principal.kind === 'agent' ? principal.id : null,
      idempotencyKey: responseKey,
      messageId: input.responseMessageId,
    });
  }
  const guarantee = decisionArtifactGuaranteeUntil(
    new Date(card.createdAt),
    new Date(card.expiresAt),
    input.resolvedAt,
  );
  const messageRepo = manager.getRepository(Message);
  await messageRepo.save(
    messageRepo.create({
      id: input.responseMessageId,
      tenantId: card.tenantId,
      threadId: card.threadId,
      senderPrincipalKind: principal.kind,
      senderAgentId: principal.kind === 'agent' ? principal.id : null,
      senderHumanUserId: principal.kind === 'human' ? principal.id : null,
      senderDisplayName:
        principal.kind === 'human' ? (principal.displayName ?? null) : null,
      idempotencyKey: responseKey,
      contentCiphertext: encrypted.ciphertext,
      contentNonce: encrypted.nonce,
      encryptionKeyId: encrypted.keyId,
      contentSizeBytes: utf8ByteLength(plaintext),
      contentFormat: MessageContentFormat.CanonicalV1,
      contentSchemaVersion: 1,
      correlationId,
      replyToMessageId: card.requestMessageId,
      status:
        recipientAgentIds.length > 0
          ? MessageStatus.Queued
          : MessageStatus.Delivered,
      createdAt: input.resolvedAt,
      expiresAt: guarantee,
    }),
  );
  if (recipientAgentIds.length > 0) {
    const queueRepo = manager.getRepository(QueueEntry);
    await queueRepo.save(
      recipientAgentIds.map((recipientAgentId) =>
        queueRepo.create({
          messageId: input.responseMessageId,
          recipientAgentId,
          tenantId: card.tenantId,
        }),
      ),
    );
  }
  return response;
}
