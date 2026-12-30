import { HttpStatus } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { RelayApiError, ValidationError } from '../common/errors';
import { isUuid } from '../common/validation';

/**
 * Recipient mailbox fence (ADR-0044): proves one recipient's mailbox
 * empty across ALL senders and keeps it that way until the single
 * allowed send lands, closing the check-then-claim TOCTOU the
 * sender-scoped shadow summary cannot. Acquire/release and every
 * enqueue touching a recipient take the same per-recipient advisory
 * transaction lock inside their transaction, so an enqueue either
 * commits before an acquire counts (and is counted) or runs after
 * the fence exists (and is gated). Claim/ack/requeue take no lock
 * but cannot create entries. Recipient-scoped only: no other
 * recipient, sender messages, or content is read. Delivery stays
 * at-least-once with idempotent processing, never exactly-once.
 */

export type MailboxFenceStateName = 'open' | 'sealed' | 'released';
export type MailboxFenceErrorCode =
  | 'mailbox_not_empty'
  | 'mailbox_fence_active'
  | 'mailbox_fenced'
  | 'mailbox_fence_epoch_mismatch';

export class MailboxFenceError extends RelayApiError {
  constructor(code: MailboxFenceErrorCode, message: string,
    details?: Record<string, unknown>) {
    super(code, HttpStatus.CONFLICT, message, details);
  }
}

export interface MailboxCounts { pending: number; claimed: number; deadLetter: number }

export interface MailboxFenceView {
  recipientAgentId: string; epoch: number; state: MailboxFenceStateName;
  allowedSenderAgentId: string; allowedIdempotencyKey: string;
  consumedMessageId: string | null; expiresAt: string; expired: boolean;
  createdAt: string; updatedAt: string;
}

export interface MailboxFenceStatus {
  version: 1; fence: MailboxFenceView | null;
  counts: MailboxCounts; snapshotAt: string;
}

export interface AcquireMailboxFenceInput {
  allowedSenderAgentId: string; allowedIdempotencyKey: string; ttlSeconds: number;
}

interface FenceRow {
  recipient_agent_id: string; epoch: string | number;
  state: MailboxFenceStateName; allowed_sender_agent_id: string;
  allowed_idempotency_key: string; consumed_message_id: string | null;
  expires_at: string | Date; created_at: string | Date; updated_at: string | Date;
}

interface Snapshot { fence: FenceRow | null; counts: MailboxCounts; snapshotAt: Date }

type QueryFn = (sql: string, params?: unknown[]) => Promise<unknown[]>;

const FENCE_COLUMNS =
  'recipient_agent_id, epoch, state, allowed_sender_agent_id, ' +
  'allowed_idempotency_key, consumed_message_id, expires_at, ' +
  'created_at, updated_at';

function lockRecipient(query: QueryFn, recipientAgentId: string) {
  return query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
    [`mailbox-fence:${recipientAgentId.toLowerCase()}`]);
}

/** One statement: all-sender counts + fence row + snapshot time. */
async function snapshot(
  query: QueryFn,
  tenantId: string,
  recipientAgentId: string,
): Promise<Snapshot> {
  const rows = (await query(
    `SELECT clock_timestamp() AS "snapshotAt",
            COUNT(qe.id) FILTER (WHERE qe.status = 'pending') AS pending,
            COUNT(qe.id) FILTER (WHERE qe.status = 'claimed') AS claimed,
            COUNT(qe.id) FILTER (WHERE qe.status = 'dead_letter')
              AS "deadLetter",
            (SELECT row_to_json(f) FROM (
               SELECT ${FENCE_COLUMNS} FROM mailbox_fences
                WHERE tenant_id = $2 AND recipient_agent_id = $1) f)
              AS fence
       FROM queue_entries qe
      WHERE qe.recipient_agent_id = $1 AND qe.tenant_id = $2`,
    [recipientAgentId, tenantId],
  )) as { pending: string; claimed: string; deadLetter: string;
    snapshotAt: string | Date; fence: FenceRow | null }[];
  const row = rows[0];
  return {
    fence: row.fence ?? null,
    counts: {
      pending: Number(row.pending),
      claimed: Number(row.claimed),
      deadLetter: Number(row.deadLetter),
    },
    snapshotAt: new Date(row.snapshotAt),
  };
}

function toView(row: FenceRow, at: Date): MailboxFenceView {
  const expiresAt = new Date(row.expires_at);
  return {
    recipientAgentId: row.recipient_agent_id,
    epoch: Number(row.epoch),
    state: row.state,
    allowedSenderAgentId: row.allowed_sender_agent_id,
    allowedIdempotencyKey: row.allowed_idempotency_key,
    consumedMessageId: row.consumed_message_id,
    expiresAt: expiresAt.toISOString(),
    expired: expiresAt.getTime() <= at.getTime(),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function toStatus(snap: Snapshot): MailboxFenceStatus {
  return {
    version: 1,
    fence: snap.fence ? toView(snap.fence, snap.snapshotAt) : null,
    counts: snap.counts,
    snapshotAt: snap.snapshotAt.toISOString(),
  };
}

function isBlocking(row: FenceRow): boolean {
  // Fail closed (R2): expiry is only the deadline for the one allowed
  // send, never an automatic release. An unreleased fence keeps
  // blocking enqueue/redeliver/acquire until explicit epoch release,
  // so protection cannot lapse silently while an outcome is open.
  return row.state !== 'released';
}

function assertScope(recipientAgentId: string, tenantId: string): void {
  if (!isUuid(recipientAgentId) || !isUuid(tenantId)) {
    throw new ValidationError('Invalid mailbox fence scope');
  }
}

export class MailboxFenceOps {
  constructor(private readonly dataSource: DataSource) {}

  /** Acquire only on a provably empty mailbox (pending+claimed = 0
   * across all senders; dead-letter is reported, never claimed, so
   * it does not block). An active fence is never replaced. */
  async acquire(recipientAgentId: string, tenantId: string,
    input: AcquireMailboxFenceInput): Promise<MailboxFenceStatus> {
    assertScope(recipientAgentId, tenantId);
    if (!isUuid(input.allowedSenderAgentId)) {
      throw new ValidationError('allowedSenderAgentId must be a UUID');
    }
    const key = input.allowedIdempotencyKey;
    if (typeof key !== 'string' || key.length < 1 || key.length > 128) {
      throw new ValidationError('allowedIdempotencyKey must be 1-128 characters');
    }
    const ttl = input.ttlSeconds;
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > 3600) {
      throw new ValidationError('ttlSeconds must be an integer 60-3600');
    }
    return this.dataSource.transaction(async (manager) => {
      const query: QueryFn = (sql, params) => manager.query(sql, params);
      await lockRecipient(query, recipientAgentId);
      const snap = await snapshot(query, tenantId, recipientAgentId);
      if (snap.counts.pending + snap.counts.claimed > 0) {
        throw new MailboxFenceError(
          'mailbox_not_empty',
          'Recipient mailbox is not empty',
          { counts: { ...snap.counts } },
        );
      }
      if (snap.fence && isBlocking(snap.fence)) {
        throw new MailboxFenceError(
          'mailbox_fence_active',
          'A mailbox fence is already active for this recipient',
          {
            epoch: Number(snap.fence.epoch),
            state: snap.fence.state,
            expiresAt: new Date(snap.fence.expires_at).toISOString(),
            counts: { ...snap.counts },
          },
        );
      }
      await query(
        `INSERT INTO mailbox_fences
           (tenant_id, recipient_agent_id, epoch, state,
            allowed_sender_agent_id, allowed_idempotency_key,
            consumed_message_id, expires_at)
         VALUES ($1, $2, 1, 'open', $3, $4, NULL,
                 clock_timestamp() + ($5 || ' seconds')::interval)
         ON CONFLICT (tenant_id, recipient_agent_id) DO UPDATE SET
           epoch = mailbox_fences.epoch + 1,
           state = 'open',
           allowed_sender_agent_id = EXCLUDED.allowed_sender_agent_id,
           allowed_idempotency_key = EXCLUDED.allowed_idempotency_key,
           consumed_message_id = NULL,
           expires_at = EXCLUDED.expires_at,
           created_at = clock_timestamp(),
           updated_at = clock_timestamp()`,
        [
          tenantId,
          recipientAgentId,
          input.allowedSenderAgentId,
          input.allowedIdempotencyKey,
          String(ttl),
        ],
      );
      return toStatus(await snapshot(query, tenantId, recipientAgentId));
    });
  }

  /** Passive: one snapshot SELECT, no requeue or other mutation. */
  async status(recipientAgentId: string, tenantId: string): Promise<MailboxFenceStatus> {
    assertScope(recipientAgentId, tenantId);
    const query: QueryFn = (sql, params) => this.dataSource.query(sql, params);
    return toStatus(await snapshot(query, tenantId, recipientAgentId));
  }

  /** Release only the exact epoch acquired; stale/released/absent
   * conflicts instead of silently freeing a newer fence. */
  async release(recipientAgentId: string, tenantId: string, epoch: number,
  ): Promise<MailboxFenceStatus> {
    assertScope(recipientAgentId, tenantId);
    if (!Number.isInteger(epoch) || epoch < 1) {
      throw new ValidationError('epoch must be a positive integer');
    }
    return this.dataSource.transaction(async (manager) => {
      const query: QueryFn = (sql, params) => manager.query(sql, params);
      await lockRecipient(query, recipientAgentId);
      const snap = await snapshot(query, tenantId, recipientAgentId);
      if (
        !snap.fence ||
        Number(snap.fence.epoch) !== epoch ||
        snap.fence.state === 'released'
      ) {
        throw new MailboxFenceError(
          'mailbox_fence_epoch_mismatch',
          'No open/sealed mailbox fence with that epoch',
          {
            epoch: snap.fence ? Number(snap.fence.epoch) : null,
            state: snap.fence?.state ?? null,
            counts: { ...snap.counts },
          },
        );
      }
      await query(
        `UPDATE mailbox_fences
            SET state = 'released', updated_at = clock_timestamp()
          WHERE tenant_id = $1 AND recipient_agent_id = $2 AND epoch = $3`,
        [tenantId, recipientAgentId, epoch],
      );
      return toStatus(await snapshot(query, tenantId, recipientAgentId));
    });
  }
}

/**
 * Enqueue gate at the start of the send transaction (locks held to
 * commit/rollback; recipients locked sorted, so group sends cannot
 * deadlock). No/released fence: proceed. Unreleased fence: only the
 * exact allowed (sender, idempotency key) send proceeds, and only
 * before expiry (database wall clock evaluated after the
 * advisory lock is held, never transaction-start now()), sealing the fence with its preallocated message id
 * in the same transaction; any other sender, including a human
 * principal (null), is rejected and a group send touching one fenced
 * recipient rolls back whole. Expired-but-unreleased still rejects
 * (fail closed, R2) until explicit epoch release.
 */
export async function assertEnqueueAllowed(
  manager: EntityManager,
  input: {
    tenantId: string;
    recipientAgentIds: string[];
    senderAgentId: string | null;
    idempotencyKey: string;
    messageId: string;
  },
): Promise<void> {
  const query: QueryFn = (sql, params) => manager.query(sql, params);
  const recipients = [
    ...new Set(input.recipientAgentIds.map((id) => id.toLowerCase())),
  ].sort();
  for (const recipientAgentId of recipients) {
    await lockRecipient(query, recipientAgentId);
    const fence = await loadFence(query, input.tenantId, recipientAgentId);
    if (!fence || fence.state === 'released') continue;
    const allowed =
      fence.state === 'open' &&
      fence.notExpired &&
      input.senderAgentId !== null &&
      input.senderAgentId.toLowerCase() ===
        fence.allowed_sender_agent_id.toLowerCase() &&
      input.idempotencyKey === fence.allowed_idempotency_key;
    if (!allowed) {
      throw new MailboxFenceError(
        'mailbox_fenced',
        'Recipient mailbox is fenced for a single allowed send',
        {
          recipientAgentId,
          epoch: Number(fence.epoch),
          state: fence.state,
        },
      );
    }
    const sealed = await query(
      `UPDATE mailbox_fences
          SET state = 'sealed', consumed_message_id = $3,
              updated_at = clock_timestamp()
        WHERE tenant_id = $1 AND recipient_agent_id = $2
          AND state = 'open'
        RETURNING recipient_agent_id`,
      [input.tenantId, recipientAgentId, input.messageId],
    );
    // TypeORM UPDATE ... RETURNING yields [rows, count].
    const sealedRows = (Array.isArray(sealed[0]) ? sealed[0] : sealed) as unknown[];
    if (sealedRows.length !== 1) {
      throw new MailboxFenceError(
        'mailbox_fenced',
        'Recipient mailbox fence was already consumed',
        { recipientAgentId, epoch: Number(fence.epoch), state: fence.state },
      );
    }
  }
}

async function loadFence(query: QueryFn, tenantId: string, recipientAgentId: string) {
  const rows = (await query(
    `SELECT ${FENCE_COLUMNS}, (expires_at > clock_timestamp()) AS "notExpired"
       FROM mailbox_fences
      WHERE tenant_id = $1 AND recipient_agent_id = $2`,
    [tenantId, recipientAgentId],
  )) as (FenceRow & { notExpired: boolean })[];
  return rows[0] ?? null;
}

/**
 * For non-send paths that would make mail claimable again (operator
 * redeliver of a dead-letter entry): same lock, and any active
 * fence rejects — dead-letter did not block acquire, so resurrecting
 * it under a fence would break the empty-mailbox proof.
 */
export async function assertMailboxNotFenced(
  manager: EntityManager, tenantId: string, recipientAgentId: string,
): Promise<void> {
  const query: QueryFn = (sql, params) => manager.query(sql, params);
  await lockRecipient(query, recipientAgentId);
  const fence = await loadFence(query, tenantId, recipientAgentId);
  if (fence && fence.state !== 'released') {
    throw new MailboxFenceError(
      'mailbox_fenced', 'Recipient mailbox is fenced for a single allowed send',
      { recipientAgentId, epoch: Number(fence.epoch), state: fence.state },
    );
  }
}
