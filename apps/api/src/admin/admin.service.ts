/**
 * AdminService — break-glass message purge & inspect (rest.md §5.8).
 *
 * No Worker A/B service implements these two operations (they are
 * admin-only, incident-only actions), so they live here, in the admin
 * module, as orchestration over the existing pieces:
 * - the message + its queue entries are deleted in one SQL `DELETE`
 *   (the DB foreign keys cascade to `queue_entries` and
 *   `processed_events` — see migration `20261207210000-Init`);
 * - inspect is metadata-only: admin authority is not content
 *   authority, so this service never decrypts message content;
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
import type { AdminInspectMessageDto } from '@kanso-relay/shared';
import { AgentsService } from '../agents/agents.service';
import type { AuthenticatedAgent } from '../auth/authenticated-agent';
import { AuditService } from '../audit/audit.service';
import { DuplicateError, NotFoundError } from '../common/errors';
import {
  Message,
  MessageContentFormat,
} from '../database/entities/message.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { Thread, ThreadKind } from '../database/entities/thread.entity';
import { RetentionService } from '../retention/retention.service';
import type { RetentionResult } from '../retention/retention.service';

@Injectable()
export class AdminService {
  constructor(
    private readonly dataSource: DataSource,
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
    const result = await this.retention.runOnce(new Date(), actor.tenantId);
    await this.audit.record({
      actor: actor.handle,
      actorAgentId: actor.agentId,
      action: 'retention.run',
      targetType: 'retention',
      targetId: null,
      metadata: { ...result },
      tenantId: actor.tenantId,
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
      const message = await messages.findOne({ where: { id: messageId, tenantId: actor.tenantId } });
      if (!message) {
        throw new NotFoundError('Message not found', { messageId });
      }
      // Decision artifacts are retention-guaranteed evidence; the
      // break-glass purge must not delete them before the horizon
      // (retention purges them afterwards, leaving the tombstone).
      const decisionRows: { decision_id: string }[] = await manager.query(
        `SELECT decision_id FROM decision_cards
          WHERE request_message_id = $1 OR response_message_id = $1`,
        [messageId],
      );
      if (decisionRows.length > 0) {
        throw new DuplicateError(
          'Decision card artifacts cannot be purged before their retention horizon',
          { messageId },
        );
      }
      // S1 admission evidence / in_doubt holds are likewise
      // retention-protected (RESTRICT FKs); purge must not destroy
      // the replay guard.
      const attemptRows: { id: string }[] = await manager.query(
        `SELECT id FROM delivery_attempts WHERE message_id = $1 LIMIT 1`,
        [messageId],
      );
      if (attemptRows.length > 0) {
        throw new DuplicateError(
          'Message has delivery admission evidence and cannot be purged',
          { messageId },
        );
      }
      await this.audit.record(
        {
          actor: actor.handle,
          actorAgentId: actor.agentId,
          action: 'message.purge',
          targetType: 'message',
          targetId: messageId,
          metadata: { reason },
          tenantId: message.tenantId,
        },
        manager,
      );
      // DB FK cascades remove queue_entries + processed_events rows.
      await messages.delete({ id: messageId, tenantId: actor.tenantId });
      return { purged: true, messageId };
    });
  }

  /**
   * Inspect one message's metadata for incident debugging.
   *
   * Gate: admin authority is not content authority. This method does
   * not decrypt and returns no `text`, `parts`, or `extensions`; the
   * explicit `contentRedacted: true` marker makes that contract clear
   * to clients. `queueEntryId`/`queueStatus` describe the earliest
   * queue entry (empty/`pending` when none remain).
   *
   * Atomicity: the metadata-only `message.inspect` audit row is
   * written in the same transaction as the metadata read. An audit
   * failure therefore returns no inspection result.
   */
  async inspectMessage(
    messageId: string,
    reason: string,
    actor: AuthenticatedAgent,
  ): Promise<AdminInspectMessageDto> {
    return this.dataSource.transaction(async (manager) => {
      const messages = manager.getRepository(Message);
      const message = await messages.findOne({ where: { id: messageId, tenantId: actor.tenantId } });
      if (!message) {
        throw new NotFoundError('Message not found', { messageId });
      }
      const entries = await manager
        .getRepository(QueueEntry)
        .find({ where: { messageId, tenantId: actor.tenantId }, order: { createdAt: 'ASC' } });
      const first = entries[0];
      const sender = message.senderAgentId ? await this.agents.findById(message.senderAgentId) : null;
      const contentFormat =
        message.contentFormat ?? MessageContentFormat.LegacyText;
      const queueStatus = first?.status ?? 'pending';
      await this.audit.record(
        {
          actor: actor.handle,
          actorAgentId: actor.agentId,
          action: 'message.inspect',
          targetType: 'message',
          targetId: messageId,
          metadata: {
            reason,
            redacted: true,
            format: contentFormat,
            schemaVersion: message.contentSchemaVersion ?? null,
            queueStatus,
          },
          tenantId: message.tenantId,
        },
        manager,
      );
      const thread = await manager
        .getRepository(Thread)
        .findOne({ where: { id: message.threadId }, select: { id: true, kind: true } });
      return {
        id: message.id,
        messageId: message.id,
        threadId: message.threadId,
        threadKind: thread?.kind ?? ThreadKind.Direct,
        sender: {
          kind: message.senderPrincipalKind === 'human' ? 'human' as const : 'agent' as const,
          id: message.senderHumanUserId ?? message.senderAgentId ?? 'unknown',
          agentId: message.senderAgentId,
          userId: message.senderHumanUserId ?? null,
          handle: sender?.handle ?? null,
          // Admin inspect is metadata-only: no display names.
          displayName: null,
          title: null,
        },
        senderAgentId: message.senderAgentId,
        senderHandle: sender?.handle ?? null,
        senderUserId: message.senderHumanUserId ?? null,
        status: message.status,
        contentSizeBytes: message.contentSizeBytes,
        contentFormat,
        contentSchemaVersion: message.contentSchemaVersion ?? null,
        correlationId: message.correlationId ?? null,
        replyToMessageId: message.replyToMessageId ?? null,
        createdAt: message.createdAt.toISOString(),
        ackedAt: message.ackedAt?.toISOString() ?? null,
        expiresAt: message.expiresAt?.toISOString() ?? null,
        queueEntryId: first?.id ?? '',
        queueStatus,
        contentRedacted: true,
      };
    });
  }

}
