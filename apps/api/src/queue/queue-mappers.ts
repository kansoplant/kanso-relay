import { Logger } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import { MessageEnvelopeError } from '@kanso-relay/shared';
import { CryptoService } from '../crypto/crypto.service';
import { Message, MessageContentFormat } from '../database/entities/message.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { Thread, ThreadKind } from '../database/entities/thread.entity';
import { projectStoredMessageContent } from '../messaging/message-content';
import { IAgentResolver } from '../ports/policy-audit.port';
import { InboxMessageDto, QueueEntryDto, toIso } from './queue.types';
import { senderPrincipal } from '../messaging/message-mappers';
import { DecisionProjection } from '../decisions/decision-projection';

/** Queue entry/inbox DTO mapping and recipient-only content projection. */
export class QueueMappers {
  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: CryptoService,
    private readonly agents: IAgentResolver,
    private readonly logger: Logger,
  ) {}

  async loadEntriesByIds(ids: string[]): Promise<QueueEntry[]> {
    if (ids.length === 0) return [];
    return this.dataSource
      .getRepository(QueueEntry)
      .find({ where: { id: In(ids) } });
  }

  async toEntryDtos(entries: QueueEntry[]): Promise<QueueEntryDto[]> {
    const handles = await this.loadHandles(
      entries.map((e) => e.recipientAgentId),
    );
    return entries.map((e) => ({
      id: e.id,
      messageId: e.messageId,
      recipientAgentId: e.recipientAgentId,
      recipientHandle: handles.get(e.recipientAgentId) ?? 'unknown',
      status: e.status,
      batchId: e.batchId,
      claimedBy: e.claimedBy,
      claimedAt: toIso(e.claimedAt),
      leasedUntil: toIso(e.leasedUntil),
      attemptCount: e.attemptCount,
      renewalCount: e.renewalCount,
      nextRetryAt: toIso(e.nextRetryAt),
      ackedAt: toIso(e.ackedAt),
      createdAt: toIso(e.createdAt) ?? '',
    }));
  }

  /** Decrypt messages for the given entries (caller is the recipient). */
  async toInboxMessages(
    entries: QueueEntry[],
  ): Promise<InboxMessageDto[]> {
    if (entries.length === 0) return [];
    const messages = await this.dataSource
      .getRepository(Message)
      .find({ where: { id: In(entries.map((e) => e.messageId)) } });
    const byId = new Map(messages.map((m) => [m.id, m]));
    const senderAgents = await this.agents.findByIds(
      messages.map((m) => m.senderAgentId).filter((id): id is string => Boolean(id)),
    );
    const threadIds = [...new Set(messages.map((m) => m.threadId))];
    const threads = threadIds.length
      ? await this.dataSource.getRepository(Thread).find({
          where: { id: In(threadIds) },
          select: { id: true, kind: true },
        })
      : [];
    const kindByThread = new Map(threads.map((t) => [t.id, t.kind]));
    const out: InboxMessageDto[] = [];
    for (const entry of entries) {
      const message = byId.get(entry.messageId);
      if (!message) continue;
      const base = {
        id: message.id,
        threadId: message.threadId,
        threadKind: kindByThread.get(message.threadId) ?? ThreadKind.Direct,
        sender: senderPrincipal(
          message,
          message.senderAgentId ? senderAgents.get(message.senderAgentId) : undefined,
        ),
        senderAgentId: message.senderAgentId,
        senderHandle: message.senderAgentId
          ? (senderAgents.get(message.senderAgentId)?.handle ?? 'unknown')
          : null,
        senderUserId: message.senderHumanUserId ?? null,
        status: message.status,
        contentSizeBytes: message.contentSizeBytes,
        contentFormat:
          message.contentFormat ?? MessageContentFormat.LegacyText,
        contentSchemaVersion: message.contentSchemaVersion ?? null,
        correlationId: message.correlationId ?? null,
        replyToMessageId: message.replyToMessageId ?? null,
        createdAt: toIso(message.createdAt) ?? '',
        ackedAt: toIso(message.ackedAt),
        expiresAt: toIso(message.expiresAt),
        queueEntryId: entry.id,
        queueStatus: entry.status,
      };
      try {
        const plaintext = this.crypto.decrypt(
          message.contentCiphertext,
          message.contentNonce,
          message.encryptionKeyId,
        );
        const projection = projectStoredMessageContent(message, plaintext);
        out.push({
          ...base,
          text: projection.text,
          schemaVersion: projection.schemaVersion,
          messageId: projection.messageId,
          parts: projection.parts,
          extensions: projection.extensions,
        });
      } catch (err) {
        // One unknown/corrupt stored message must not poison the
        // batch: return it content-free with a typed code and leave
        // lease/ack/retry semantics intact for the recipient.
        const code =
          err instanceof MessageEnvelopeError
            ? err.code
            : 'content_decode_failed';
        this.logger.warn(
          `Stored message ${message.id} failed content decode: ${code}`,
        );
        out.push({
          ...base,
          text: '',
          schemaVersion: 1,
          messageId: message.id,
          parts: [],
          extensions: {},
          contentError: { code },
        });
      }
    }
    // Decision state per recipient agent (can_resolve is personal).
    const partsById = new Map(out.map((m) => [m.id, m.parts]));
    const projection = new DecisionProjection(this.dataSource, this.crypto);
    const byRecipient = new Map<string, Message[]>();
    for (const entry of entries) {
      const message = byId.get(entry.messageId);
      if (!message) continue;
      const list = byRecipient.get(entry.recipientAgentId) ?? [];
      list.push(message);
      byRecipient.set(entry.recipientAgentId, list);
    }
    for (const [recipientAgentId, recipientMessages] of byRecipient) {
      const decisions = await projection.forMessages(recipientMessages, {
        kind: 'agent', id: recipientAgentId,
        tenantId: recipientMessages[0].tenantId,
      }, partsById);
      for (const dto of out) {
        if (decisions.has(dto.id)) dto.decision = decisions.get(dto.id);
      }
    }
    return out;
  }

  async loadHandles(agentIds: string[]): Promise<Map<string, string>> {
    const agents = await this.agents.findByIds(agentIds);
    return new Map(
      [...agents.entries()].map(([id, a]) => [id, a.handle] as [string, string]),
    );
  }
}
