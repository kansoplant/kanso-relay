import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { MESSAGE_TTL_ACKED_HOURS } from '@kanso-relay/shared';
import { Message, MessageStatus } from '../database/entities/message.entity';
import { QueueEntry, QueueEntryStatus } from '../database/entities/queue-entry.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { AckResponse, UUID_RE, addHours } from './queue.types';

/** Idempotent batch/message ack operations. */
export class QueueAck {
  constructor(private readonly dataSource: DataSource) {}

  async ack(
    agentId: string,
    batchId: string,
    entryIds: string[],
  ): Promise<AckResponse> {
    if (!batchId || !UUID_RE.test(batchId)) {
      throw new UnprocessableEntityException('batchId must be a UUID');
    }
    if (!Array.isArray(entryIds) || entryIds.length === 0) {
      throw new UnprocessableEntityException('entryIds must not be empty');
    }
    const { acked, missing } = await this.dataSource.transaction(
      async (manager) => {
        const entryRepo = manager.getRepository(QueueEntry);
        const batchExists = await entryRepo.findOne({
          where: { batchId, recipientAgentId: agentId },
        });
        if (!batchExists) {
          // A stale batch (its entries were requeued and re-claimed
          // under a new batch, or the lease expired) is not a 404 when
          // the caller is acking their own entries: those entries land
          // in `missing` via the batch predicate in applyAck.
          const ownEntry = await entryRepo.findOne({
            where: { id: In(entryIds), recipientAgentId: agentId },
          });
          if (!ownEntry) {
            throw new NotFoundException('Batch not found');
          }
        }
        return this.applyAck(manager, agentId, batchId, entryIds);
      },
    );
    return { batchId, acked, missing };
  }

  /**
   * MCP `ack` semantics (docs/api/mcp.md §3.6): ack by message id, no
   * batch. Same idempotency and message-completion rules as {@link ack};
   * `batchId` is empty in the response because MCP has no batch.
   * The live-lease rule still applies: an entry whose lease expired
   * lands in `missing` instead of being acked.
   */
  async ackByMessageIds(
    agentId: string,
    messageIds: string[],
  ): Promise<AckResponse> {
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      throw new UnprocessableEntityException('messageIds must not be empty');
    }
    const { acked, missing } = await this.dataSource.transaction(
      async (manager) => {
        const ackedMessageIds: string[] = [];
        const missingMessageIds: string[] = [];
        for (const messageId of messageIds) {
          const entry = await manager
            .getRepository(QueueEntry)
            .findOne({ where: { messageId, recipientAgentId: agentId } });
          if (!entry) {
            missingMessageIds.push(messageId);
            continue;
          }
          const r = await this.applyAck(manager, agentId, null, [entry.id]);
          if (r.acked.length > 0) ackedMessageIds.push(messageId);
          else missingMessageIds.push(messageId);
        }
        return { acked: ackedMessageIds, missing: missingMessageIds };
      },
    );
    return { batchId: '', acked, missing };
  }

  // ---- Reads -------------------------------------------------------------

  /** List the caller's own entries (metadata only); requeues expired first. */

  /**
   * Shared ack application inside a transaction. The ack itself is one
   * conditional `UPDATE ... RETURNING` per entry (finding 4.1): it only
   * takes effect when the entry is the caller's, still `claimed`, under
   * the given `batchId` (when one is given — MCP passes `null` and the
   * batch predicate is skipped), and its lease is still live. Entries
   * failing the predicate go to `missing` — a foreign batch, an expired
   * lease, an already-acked entry, or a foreign entry are all the same
   * outcome, never an error and never a second effect.
   */
  private async applyAck(
    manager: EntityManager,
    agentId: string,
    batchId: string | null,
    entryIds: string[],
  ): Promise<{ acked: string[]; missing: string[] }> {
    const entryRepo = manager.getRepository(QueueEntry);
    const messageRepo = manager.getRepository(Message);
    const acked: string[] = [];
    const missing: string[] = [];
    const touchedMessageIds = new Set<string>();
    const now = new Date();
    for (const entryId of entryIds) {
      // NOTE: for UPDATE/DELETE TypeORM returns [rows, rowCount], not
      // the rows array itself — destructure the first element.
      const [updated]: [{ id: string; message_id: string }[], number] =
        await manager.query(
          `UPDATE queue_entries
            SET status = 'acked', acked_at = now()
          WHERE id = $1 AND recipient_agent_id = $2
            AND ($3::uuid IS NULL OR batch_id = $3)
            AND status = 'claimed'
            AND (leased_until > $4 OR EXISTS (
              SELECT 1 FROM delivery_attempts da
               WHERE da.delivery_id = queue_entries.id
                 AND da.evidence_state = 'accepted_to_session'))
          RETURNING id, message_id`,
          [entryId, agentId, batchId, now],
        );
      const rows = updated;
      if (rows.length === 0) {
        missing.push(entryId);
        continue;
      }
      const messageId = rows[0].message_id;
      // The (messageId, handler) pair is UNIQUE, but a group message
      // is acked once per recipient, so the handler event is recorded
      // only once per message. Per-agent idempotency is already
      // enforced by the conditional UPDATE above (a repeat ack by the
      // same agent finds the entry `acked`, not `claimed`).
      //
      // Review V2 finding 6.3: this used to be find-then-insert, so
      // two recipients acking the same group message concurrently
      // could both pass the find and the loser's INSERT violated
      // `UQ_processed_events_message_handler` (23505), failing a
      // legitimate ack and rolling back its entry update. A single
      // `INSERT ... ON CONFLICT DO NOTHING` (no conflict target, so
      // it covers both the `event_id` and the `(message_id, handler)`
      // unique constraints) makes the record idempotent at the DB:
      // the concurrent loser waits for the winner's transaction and
      // then inserts nothing, without aborting its own transaction.
      await manager.query(
        `INSERT INTO processed_events (event_id, message_id, handler, processed_at)
         VALUES ($1, $2, 'queue.ack', now())
         ON CONFLICT DO NOTHING`,
        [`ack:${messageId}:${agentId}`, messageId],
      );
      acked.push(entryId);
      touchedMessageIds.add(messageId);
    }
    for (const messageId of touchedMessageIds) {
      const remaining = await entryRepo.count({
        where: { messageId, status: In([QueueEntryStatus.Pending, QueueEntryStatus.Claimed]) },
      });
      if (remaining === 0) {
        const message = await messageRepo.findOne({ where: { id: messageId } });
        if (message && message.status !== MessageStatus.Acked) {
          const now = new Date();
          message.status = MessageStatus.Acked;
          message.ackedAt = now;
          // ACK ends only this agent's queue entry (ADR-0033): a
          // human-participant message keeps shared retention
          // (expiresAt null) and is never shortened to acked+24h.
          const humanMembers = await manager
            .getRepository(ThreadMember)
            .count({ where: { threadId: message.threadId, principalKind: 'human' } });
          // Decision artifacts keep their guarantee horizon: ACK
          // ends the queue entry, never the card's retention.
          const decisionRows: { decision_id: string }[] = await manager.query(
            `SELECT decision_id FROM decision_cards
              WHERE request_message_id = $1 OR response_message_id = $1`,
            [message.id],
          );
          if (decisionRows.length > 0) {
            // leave expiresAt untouched
          } else if (message.expiresAt && humanMembers === 0) {
            message.expiresAt = addHours(now, MESSAGE_TTL_ACKED_HOURS);
          } else if (humanMembers > 0) {
            message.expiresAt = null;
          }
          await messageRepo.save(message);
        }
      }
    }
    return { acked, missing };
  }
}
