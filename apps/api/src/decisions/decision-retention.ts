import { EntityManager } from 'typeorm';
import {
  DEAD_LETTER_TTL_DAYS,
  MESSAGE_TTL_ACKED_HOURS,
  MESSAGE_TTL_UNACKED_DAYS,
} from '@kanso-relay/shared';

/**
 * Decision-artifact retention (plan storage gate, Owner chốt
 * 2026-12-28), executed inside the retention transaction before the
 * generic message TTL steps:
 *
 * 1. Overdue pending cards transition to `expired` with a tombstone
 *    (terminal instant = `expires_at`, so the retry window is
 *    measured from expiry, not from whenever retention noticed).
 * 2. Terminal cards past their artifact guarantee (creation + 90
 *    days, or max(expires, terminal) + 7 days) lose their content
 *    artifacts: idempotency rows, full state and the request /
 *    response messages. The tombstone is never deleted.
 *
 * Before the guarantee nothing here deletes artifacts, and the
 * generic TTL steps cannot either: decision messages carry
 * `expires_at` = the guarantee, ACK/dead-letter never shorten it,
 * and the state-row FKs RESTRICT message deletion as a backstop.
 * Queue entries are transport only: they expire on the normal
 * transport TTL (unacked 7 days, acked 24 hours, dead-letter
 * 14 days) via `expireDecisionQueueEntries`, which deletes the
 * entry rows only and never the request/response artifacts.
 */

interface ExpiredRow {
  decision_id: string;
  thread_id: string;
  created_at: Date | string;
  expires_at: Date | string;
}

interface PurgeRow {
  decision_id: string;
  thread_id: string;
  status: string;
  created_at: Date | string;
  expires_at: Date | string;
  terminal_at: Date | string;
  request_message_id: string;
  response_message_id: string | null;
}

function decisionRows<T>(rows: unknown): T[] {
  if (!Array.isArray(rows)) return [];
  return rows.filter(
    (row): row is T =>
      Boolean(row) &&
      typeof row === 'object' &&
      typeof (row as { decision_id?: unknown }).decision_id === 'string',
  );
}

export async function expireOverdueDecisions(
  manager: EntityManager,
  now: Date,
  tenantId?: string,
): Promise<number> {
  // TypeORM UPDATE ... RETURNING yields [rows, count]; treating
  // the result as rows silently drops every row (and its
  // tombstone), which the in-memory fake now models too.
  const [rows]: [ExpiredRow[], number] = await manager.query(
    `UPDATE decision_cards
        SET status = 'expired', terminal_at = expires_at
      WHERE status = 'pending' AND expires_at <= $1
        AND ($2::uuid IS NULL OR tenant_id = $2)
      RETURNING decision_id, thread_id, created_at, expires_at`,
    [now, tenantId ?? null],
  );
  for (const row of rows) {
    await manager.query(
      `INSERT INTO decision_tombstones
         (decision_id, thread_id, status, created_at, expires_at,
          terminal_at)
       VALUES ($1, $2, 'expired', $3, $4, $4)
       ON CONFLICT (decision_id) DO NOTHING`,
      [row.decision_id, row.thread_id, row.created_at, row.expires_at],
    );
  }
  return rows.length;
}

export async function purgeDecisionArtifacts(
  manager: EntityManager,
  now: Date,
  tenantId?: string,
): Promise<number> {
  let purged = 0;
  for (;;) {
    const rows = decisionRows<PurgeRow>(
      await manager.query(
        `SELECT decision_id, thread_id, status, created_at,
                expires_at, terminal_at, request_message_id,
                response_message_id
           FROM decision_cards
          WHERE status <> 'pending'
            AND artifact_guarantee_until < $1
            AND ($2::uuid IS NULL OR tenant_id = $2)
          ORDER BY artifact_guarantee_until ASC
          LIMIT 500
          FOR UPDATE SKIP LOCKED`,
        [now, tenantId ?? null],
      ),
    );
    if (rows.length === 0) return purged;
    for (const row of rows) {
      // Tombstone first: there is never an instant where a purged
      // card is indistinguishable from one that never existed.
      await manager.query(
        `INSERT INTO decision_tombstones
           (decision_id, thread_id, status, created_at, expires_at,
            terminal_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (decision_id) DO NOTHING`,
        [
          row.decision_id, row.thread_id, row.status, row.created_at,
          row.expires_at, row.terminal_at,
        ],
      );
      await manager.query(
        `DELETE FROM decision_idempotency WHERE decision_id = $1`,
        [row.decision_id],
      );
      await manager.query(
        `DELETE FROM decision_cards WHERE decision_id = $1`,
        [row.decision_id],
      );
      const messageIds = [
        row.request_message_id,
        ...(row.response_message_id ? [row.response_message_id] : []),
      ];
      await manager.query(
        `DELETE FROM messages WHERE id = ANY($1::uuid[])`,
        [messageIds],
      );
      purged += 1;
    }
    if (rows.length < 500) return purged;
  }
}

/**
 * Transport-TTL expiry for decision queue entries only. The
 * request/response messages keep their artifact guarantee, so
 * generic retention never marks or purges them early — but the
 * queue entries must still age out on the normal transport TTL
 * instead of lingering claimable until the 90-day guarantee:
 * unacked (pending/claimed) 7 days from entry creation, acked
 * 24 hours from ACK, dead-letter 14 days from entry creation.
 * Deleting an entry never touches the card or its artifacts;
 * the card stays selectable through the decision API.
 */
export async function expireDecisionQueueEntries(
  manager: EntityManager,
  now: Date,
  tenantId?: string,
): Promise<number> {
  const cutoff = (ms: number) => new Date(now.getTime() - ms);
  const [rows]: [{ id: string }[], number] = await manager.query(
    `DELETE FROM queue_entries q
      USING decision_cards c
      WHERE (c.request_message_id = q.message_id
          OR c.response_message_id = q.message_id)
        AND ($1::uuid IS NULL OR q.tenant_id = $1)
        AND NOT EXISTS (SELECT 1 FROM delivery_attempts da
                         WHERE da.delivery_id = q.id)
        AND ((q.status IN ('pending', 'claimed')
                AND q.created_at <= $2)
          OR (q.status = 'acked' AND q.acked_at <= $3)
          OR (q.status = 'dead_letter' AND q.created_at <= $4))
      RETURNING q.id`,
    [
      tenantId ?? null,
      cutoff(MESSAGE_TTL_UNACKED_DAYS * 24 * 3600 * 1000),
      cutoff(MESSAGE_TTL_ACKED_HOURS * 3600 * 1000),
      cutoff(DEAD_LETTER_TTL_DAYS * 24 * 3600 * 1000),
    ],
  );
  return rows.length;
}
