/**
 * AdminService — break-glass message purge & inspect (rest.md §5.8).
 *
 * No Worker A/B service implements these two operations (they are
 * admin-only, incident-only actions), so they live here, in the admin
 * module, as orchestration over the existing pieces:
 * - the message + its queue entries are deleted in one SQL `DELETE`
 *   (the DB foreign keys cascade to `queue_entries` and
 *   `processed_events` — see migration `20261207210000-Init`);
 * - content is decrypted only through `CryptoService` (the crypto
 *   module stays the only place that touches the master key);
 * - every call writes a metadata-only audit row (`message.purge` /
 *   `message.inspect`) with the mandatory `reason`.
 *
 * Deliberate deviation from rest.md §5.8: the contract asks for a
 * 24-hour dedup tombstone after a purge. There is no tombstone table
 * in the M1 schema, and adding one would be a schema change outside
 * this task's transport-only scope. The audit row (`message.purge`,
 * retained 30 days) is the durable record instead, and a repeat purge
 * of the same id returns 404 (the message is gone). See the changelog
 * and `docs/api/rest.md` for the recorded deviation.
 */
import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { InboxMessageDto } from '@kanso-relay/shared';
import { AgentsService } from '../agents/agents.service';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { AuditService } from '../audit/audit.service';
import { NotFoundError } from '../common/errors';
import { CryptoService } from '../crypto/crypto.service';
import {
  Message,
  MessageContentFormat,
} from '../database/entities/message.entity';
import { projectStoredMessageContent } from '../messaging/message-content';
import { MessageEnvelopeError } from '@kanso-relay/shared';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { RetentionService } from '../retention/retention.service';
import type { RetentionResult } from '../retention/retention.service';

@Injectable()
export class AdminService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly agents: AgentsService,
    private readonly retention: RetentionService,
  ) {}

  /**
   * Run the retention job on demand (manual/backfill trigger for
   * `POST /admin/retention/run`). The in-process daily timer resets
   * on restart, so after downtime an operator triggers a catch-up
   * run here instead of waiting up to 24 h. Every run is audit-logged
   * (`retention.run`, counts only — no message content).
   */
  async runRetention(
    actor: AuthenticatedAgent,
  ): Promise<RetentionResult> {
    const result = await this.retention.runOnce();
    await this.audit.record({
      actor: actor.handle,
      actorAgentId: actor.agentId,
      action: 'retention.run',
      targetType: 'retention',
      targetId: null,
      metadata: { ...result },
    });
    return result;
  }

  /**
   * Delete a message and its queue entries immediately (no TTL wait).
   * Returns 404 when the message does not exist (including when it was
   * already purged — a repeat purge is not silently a success).
   *
   * Atomicity (finding 4.4): the audit row is written FIRST, inside the
   * same transaction as the delete. A failure at any point rolls back
   * both — the message survives and no partial audit row exists.
   */
  async purgeMessage(
    messageId: string,
    reason: string,
    actor: AuthenticatedAgent,
  ): Promise<{ purged: boolean; messageId: string }> {
    return this.dataSource.transaction(async (manager) => {
      const messages = manager.getRepository(Message);
      const message = await messages.findOne({ where: { id: messageId } });
      if (!message) {
        throw new NotFoundError('Message not found', { messageId });
      }
      await this.audit.record(
        {
          actor: actor.handle,
          actorAgentId: actor.agentId,
          action: 'message.purge',
          targetType: 'message',
          targetId: messageId,
          metadata: { reason },
        },
        manager,
      );
      // DB FK cascades remove queue_entries + processed_events rows.
      await messages.delete({ id: messageId });
      return { purged: true, messageId };
    });
  }

  /**
   * Decrypt one message for incident debugging. The decrypted text is
   * returned ONLY to this single call; there is no bulk-view endpoint.
   * `queueEntryId`/`queueStatus` describe the message's earliest queue
   * entry (empty/`pending` when the message has no entries left) so the
   * shape stays `InboxMessageDto`.
   *
   * Atomicity (finding 4.4): the `message.inspect` audit row is written
   * inside the same transaction BEFORE decryption, so a successful
   * disclosure always has a preceding audit record. Decryption itself
   * is read-only; if it fails, the transaction rolls back the audit row
   * too — no disclosure happened, so no audit row is owed.
   */
  async inspectMessage(
    messageId: string,
    reason: string,
    actor: AuthenticatedAgent,
  ): Promise<InboxMessageDto> {
    return this.dataSource.transaction(async (manager) => {
      const messages = manager.getRepository(Message);
      const message = await messages.findOne({ where: { id: messageId } });
      if (!message) {
        throw new NotFoundError('Message not found', { messageId });
      }
      const entries = await manager
        .getRepository(QueueEntry)
        .find({ where: { messageId }, order: { createdAt: 'ASC' } });
      const first = entries[0];
      const sender = await this.agents.findById(message.senderAgentId);
      await this.audit.record(
        {
          actor: actor.handle,
          actorAgentId: actor.agentId,
          action: 'message.inspect',
          targetType: 'message',
          targetId: messageId,
          metadata: { reason },
        },
        manager,
      );
      const plaintext = this.crypto.decrypt(
        message.contentCiphertext,
        message.contentNonce,
        message.encryptionKeyId,
      );
      const base = {
        id: message.id,
        threadId: message.threadId,
        senderAgentId: message.senderAgentId,
        senderHandle: sender?.handle ?? 'unknown',
        status: message.status,
        contentSizeBytes: message.contentSizeBytes,
        contentFormat:
          message.contentFormat ?? MessageContentFormat.LegacyText,
        contentSchemaVersion: message.contentSchemaVersion ?? null,
        correlationId: message.correlationId ?? null,
        replyToMessageId: message.replyToMessageId ?? null,
        createdAt: message.createdAt.toISOString(),
        ackedAt: message.ackedAt?.toISOString() ?? null,
        expiresAt: message.expiresAt.toISOString(),
        queueEntryId: first?.id ?? '',
        queueStatus: first?.status ?? 'pending',
      };
      try {
        const projection = projectStoredMessageContent(message, plaintext);
        return {
          ...base,
          text: projection.text,
          schemaVersion: projection.schemaVersion,
          messageId: projection.messageId,
          parts: projection.parts,
          extensions: projection.extensions,
        };
      } catch (err) {
        return {
          ...base,
          text: '',
          schemaVersion: 1 as const,
          messageId: message.id,
          parts: [],
          extensions: {},
          contentError: {
            code:
              err instanceof MessageEnvelopeError
                ? err.code
                : 'content_decode_failed',
          },
        };
      }
    });
  }
}
