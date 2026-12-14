import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import {
  CLAIM_LEASE_SECONDS,
  MAX_CLAIM_LIMIT,
  MAX_LEASE_RENEWALS,
  MAX_QUEUE_ATTEMPTS,
  MESSAGE_TTL_ACKED_HOURS,
  DEAD_LETTER_TTL_DAYS,
  REQUEUE_BACKOFF_BASE_SECONDS,
  REQUEUE_BACKOFF_MAX_SECONDS,
  JsonValue,
  MessageEnvelopeError,
  MessagePart,
} from '@kanso-relay/shared';
import { CryptoService } from '../crypto/crypto.service';
import { Message, MessageStatus } from '../database/entities/message.entity';
import {
  QueueEntry,
  QueueEntryStatus,
} from '../database/entities/queue-entry.entity';
import {
  AGENT_RESOLVER,
  AUDIT_LOGGER,
  IAuditLogger,
  IAgentResolver,
} from '../ports/policy-audit.port';
import { MessageDto } from '../messaging/messaging.service';
import { projectStoredMessageContent } from '../messaging/message-content';
import { MessageContentFormat } from '../database/entities/message.entity';

/** Mirrors `QueueEntryDto` in `@kanso-relay/shared`. */
export interface QueueEntryDto {
  id: string;
  messageId: string;
  recipientAgentId: string;
  recipientHandle: string;
  status: QueueEntryStatus;
  batchId: string | null;
  claimedBy: string | null;
  claimedAt: string | null;
  leasedUntil: string | null;
  attemptCount: number;
  renewalCount: number;
  nextRetryAt: string | null;
  ackedAt: string | null;
  createdAt: string;
}

/** Mirrors `InboxMessageDto` in `@kanso-relay/shared` — decrypted, recipient only. */
export interface InboxMessageDto extends MessageDto {
  text: string;
  schemaVersion: 1;
  messageId: string;
  parts: MessagePart[];
  extensions: Record<string, JsonValue>;
  contentError?: { code: string };
  queueEntryId: string;
  queueStatus: QueueEntryStatus;
}

/** Mirrors `ClaimResponse` in `@kanso-relay/shared`. */
export interface ClaimResponse {
  batchId: string;
  leaseSeconds: number;
  leasedUntil: string;
  entries: QueueEntryDto[];
  messages: InboxMessageDto[];
  count: number;
}

/** Mirrors `AckResponse` in `@kanso-relay/shared`. */
export interface AckResponse {
  batchId: string;
  acked: string[];
  missing: string[];
}

/** Mirrors `RenewResponse` in `@kanso-relay/shared`. */
export interface RenewResponse {
  batchId: string;
  leaseSeconds: number;
  leasedUntil: string;
  /** Entry ids whose lease was extended in this call. */
  renewed: string[];
  /** Entry ids of the batch that could not be renewed (already acked,
   *  expired, or at the renewal cap) — listed, not an error, unless
   *  NOTHING could be renewed (then the call fails, see `renew`). */
  notRenewable: string[];
}

export interface RequeueResult {
  requeued: number;
  deadLettered: number;
}

export interface QueueDepth {
  totalPending: number;
  totalClaimed: number;
  totalDeadLetter: number;
  byAgent: {
    agentId: string;
    handle: string;
    pending: number;
    claimed: number;
    deadLetter: number;
  }[];
}

export interface ListQuery {
  limit?: number;
  offset?: number;
}

export interface ListEntriesQuery extends ListQuery {
  status?: QueueEntryStatus;
}

export interface Paginated<T> {
  data: T[];
  total: number;
  limit: number;
  offset: number;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toIso(d: Date | string | null): string | null {
  if (!d) return null;
  return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
}

function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 60 * 60 * 1000);
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

/**
 * QueueService — claim/lease, ack, retry/requeue, dead-letter (service
 * layer only, no HTTP). Owns `queue_entries` and `processed_events`.
 *
 * Delivery guarantee: at-least-once with idempotent processing.
 * This service never claims exactly-once delivery.
 *
 * Attempt accounting (deliberate, see also the report): `attemptCount`
 * counts CLAIMS — it is incremented once per claim. `requeueExpired`
 * does NOT increment it again, otherwise a message would reach the
 * dead-letter queue after ~3 claim/expire cycles instead of the
 * specified 5 attempts (`MAX_QUEUE_ATTEMPTS`). An expired lease with
 * `attemptCount >= 5` dead-letters the entry.
 *
 * Isolation: every method takes the caller's `agentId` and only ever
 * touches entries where `recipient_agent_id = agentId`. There is no
 * way to read, claim or ack another agent's queue through this service.
 */
@Injectable()
export class QueueService {
  private readonly logger = new Logger(QueueService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: CryptoService,
    @Inject(AGENT_RESOLVER) private readonly agents: IAgentResolver,
    @Inject(AUDIT_LOGGER) private readonly audit: IAuditLogger,
  ) {}

  /** Backoff before a requeued entry may be claimed again. */
  static backoffSeconds(attemptCount: number): number {
    const exp = Math.max(0, attemptCount - 1);
    return Math.min(
      REQUEUE_BACKOFF_BASE_SECONDS * 2 ** exp,
      REQUEUE_BACKOFF_MAX_SECONDS,
    );
  }

  // ---- Requeue -----------------------------------------------------------

  /**
   * Return claimed entries whose lease expired to `pending` (or to
   * `dead_letter` after `MAX_QUEUE_ATTEMPTS` attempts). Runs
   * automatically inside `claim`/`listEntries`/`inbox` and manually via
   * `POST /queue/requeue-expired`.
   *
   * Atomic (CODE-REVIEW-REMEDIATION-2026-12-08, finding 4.2): each
   * branch is a single conditional `UPDATE ... RETURNING`, so
   * concurrent callers — or a claim racing a requeue — can each move
   * an entry at most once. Counts come from the RETURNING rows, never
   * from a stale in-memory read.
   */
  async requeueExpired(
    recipientAgentId?: string,
    now: Date = new Date(),
  ): Promise<RequeueResult> {
    const result = await this.dataSource.transaction(async (manager) => {
      const requeuedRows = await this.requeueExpiredBatch(
        manager,
        recipientAgentId,
        now,
        false,
      );
      const deadRows = await this.requeueExpiredBatch(
        manager,
        recipientAgentId,
        now,
        true,
      );
      for (const messageId of new Set(deadRows.map((r) => r.message_id))) {
        await this.syncDeadLetterMessage(manager, messageId);
      }
      return { requeued: requeuedRows.length, deadLettered: deadRows.length };
    });

    if (result.deadLettered > 0) {
      await this.auditBestEffort({
        actor: 'system',
        actorAgentId: null,
        action: 'queue.dead_letter',
        targetType: 'queue_entry',
        targetId: recipientAgentId ?? null,
        metadata: {
          deadLettered: result.deadLettered,
          recipientAgentId: recipientAgentId ?? null,
        },
      });
    }
    return result;
  }

  // ---- Claim -------------------------------------------------------------

  /**
   * Atomically claim pending entries as one batch: requeues this
   * recipient's expired leases first, then claims up to `limit`
   * (default: all pending, max `MAX_CLAIM_LIMIT` = 100) with one shared
   * `batchId` and a 300 s lease, in a single transaction. The pending
   * select uses `FOR UPDATE SKIP LOCKED` so concurrent claims cannot
   * take the same entry. An empty claim still returns 200 with a fresh
   * `batchId` and `count: 0`.
   */
  async claim(recipientAgentId: string, limit?: number): Promise<ClaimResponse> {
    const effectiveLimit = this.normalizeClaimLimit(limit);
    const now = new Date();
    const batchId = randomUUID();
    const leasedUntil = new Date(now.getTime() + CLAIM_LEASE_SECONDS * 1000);

    const claimed = await this.dataSource.transaction(async (manager) => {
      await this.requeueExpiredInTx(manager, recipientAgentId, now);
      const rows: { id: string }[] = await manager.query(
        `SELECT id FROM queue_entries
          WHERE recipient_agent_id = $1 AND status = 'pending'
            AND (next_retry_at IS NULL OR next_retry_at <= $2)
          ORDER BY created_at ASC
          LIMIT $3
          FOR UPDATE SKIP LOCKED`,
        [recipientAgentId, now, effectiveLimit],
      );
      if (rows.length === 0) return [] as QueueEntry[];
      const ids = rows.map((r) => r.id);
      const repo = manager.getRepository(QueueEntry);
      const entries = await repo.find({ where: { id: In(ids) } });
      const byId = new Map(entries.map((e) => [e.id, e]));
      const ordered = ids
        .map((id) => byId.get(id))
        .filter((e): e is QueueEntry => e !== undefined);
      for (const entry of ordered) {
        entry.status = QueueEntryStatus.Claimed;
        entry.batchId = batchId;
        entry.claimedBy = recipientAgentId;
        entry.claimedAt = now;
        entry.leasedUntil = leasedUntil;
        entry.attemptCount += 1;
        entry.renewalCount = 0;
        entry.nextRetryAt = null;
      }
      // One UPDATE for the whole batch (Review V2 6.7): the rows are
      // already locked by the SELECT ... FOR UPDATE above.
      // `repo.save(ordered)` made TypeORM run one UPDATE per entry in
      // parallel (SubjectExecutor Promise.all) on this transaction's
      // single pg client — the `client.query()` deprecation warning
      // that pg@9 turns into an error.
      await manager.query(
        `UPDATE queue_entries
          SET status = 'claimed', batch_id = $1, claimed_by = $2,
              claimed_at = $3, leased_until = $4,
              attempt_count = attempt_count + 1, renewal_count = 0,
              next_retry_at = NULL, updated_at = $3
        WHERE id = ANY($5::uuid[])`,
        [batchId, recipientAgentId, now, leasedUntil, ordered.map((e) => e.id)],
      );
      const messageIds = [...new Set(ordered.map((e) => e.messageId))];
      for (const messageId of messageIds) {
        await this.syncDeliveredMessage(manager, messageId);
      }
      return ordered;
    });

    const entriesDto = await this.toEntryDtos(claimed);
    const messages = await this.toInboxMessages(claimed);
    return {
      batchId,
      leaseSeconds: CLAIM_LEASE_SECONDS,
      leasedUntil: leasedUntil.toISOString(),
      entries: entriesDto,
      messages,
      count: claimed.length,
    };
  }

  // ---- Lease renewal (M3, ADR-0012, FR-M4) ------------------------------

  /**
   * Extend the lease of a claimed batch by one more `CLAIM_LEASE_SECONDS`
   * (300 s) from NOW — not from the old `leasedUntil`, so rapid renews
   * cannot accumulate lease time. Only the batch owner (the recipient
   * who claimed it) may renew; only entries still `claimed` with a live
   * lease are renewed, the rest are listed in `notRenewable`.
   *
   * Failure modes (explicit, no silent extension):
   * - batch does not exist or belongs to another agent -> 404.
   * - `batchId` is not a UUID -> 422.
   * - nothing renewable because every live entry's lease already
   *   expired -> 422 (the batch will be requeued on the next read).
   * - nothing renewable because every live entry hit
   *   `MAX_LEASE_RENEWALS` -> 422 (lease cannot be held forever; a
   *   crashed worker's batch must eventually return to `pending`).
   * - nothing renewable because every entry was already acked -> 422.
   * A partial renew (some entries renewable, some not) succeeds and
   * reports both lists.
   */
  async renew(agentId: string, batchId: string): Promise<RenewResponse> {
    if (!batchId || !UUID_RE.test(batchId)) {
      throw new UnprocessableEntityException('batchId must be a UUID');
    }
    const now = new Date();
    const leasedUntil = new Date(now.getTime() + CLAIM_LEASE_SECONDS * 1000);
    const { renewed, notRenewable } = await this.dataSource.transaction(
      async (manager) => {
        const repo = manager.getRepository(QueueEntry);
        const entries = await repo.find({
          where: { batchId, recipientAgentId: agentId },
        });
        if (entries.length === 0) {
          throw new NotFoundException('Batch not found');
        }
        const renewed: string[] = [];
        const notRenewable: string[] = [];
        let sawExpired = false;
        let sawCapped = false;
        const toSave: QueueEntry[] = [];
        for (const entry of entries) {
          if (entry.status !== QueueEntryStatus.Claimed) {
            notRenewable.push(entry.id);
            continue;
          }
          if (!entry.leasedUntil || entry.leasedUntil <= now) {
            sawExpired = true;
            notRenewable.push(entry.id);
            continue;
          }
          if (entry.renewalCount >= MAX_LEASE_RENEWALS) {
            sawCapped = true;
            notRenewable.push(entry.id);
            continue;
          }
          entry.leasedUntil = leasedUntil;
          entry.renewalCount += 1;
          toSave.push(entry);
          renewed.push(entry.id);
        }
        if (renewed.length === 0) {
          if (sawExpired) {
            throw new UnprocessableEntityException(
              'Lease expired; the batch can no longer be renewed',
            );
          }
          if (sawCapped) {
            throw new UnprocessableEntityException(
              `Lease renewal limit reached (${MAX_LEASE_RENEWALS} renewals)`,
            );
          }
          throw new UnprocessableEntityException(
            'Batch has no live lease to renew',
          );
        }
        // One UPDATE for the batch, not `repo.save(toSave)` — see the
        // claim path (Review V2 6.7): TypeORM updates saved entities
        // in parallel on the transaction's single pg client.
        await manager.query(
          `UPDATE queue_entries
            SET leased_until = $1, renewal_count = renewal_count + 1,
                updated_at = $2
          WHERE id = ANY($3::uuid[])`,
          [leasedUntil, now, toSave.map((e) => e.id)],
        );
        return { renewed, notRenewable };
      },
    );
    return {
      batchId,
      leaseSeconds: CLAIM_LEASE_SECONDS,
      leasedUntil: leasedUntil.toISOString(),
      renewed,
      notRenewable,
    };
  }

  // ---- Ack ---------------------------------------------------------------

  /**
   * Ack entries of a claimed batch. Idempotent: a second ack for an
   * entry already acked lands in `missing` — no error, no second effect.
   * Each first ack records `processed_events`
   * (`ack:<message_id>:<agent_id>`, handler `queue.ack`). When ALL
   * entries of a message are acked, the message becomes `acked` with
   * `ackedAt = now` and `expiresAt = ackedAt + 24 h`.
   *
   * Batch-bound (CODE-REVIEW-REMEDIATION-2026-12-08, finding 4.1): an
   * ack only takes effect for entries still `claimed` under THIS
   * `batchId` with a live lease. An entry from another batch, or whose
   * lease already expired, lands in `missing` — the entry keeps its
   * current batch/lease and may still be requeued and re-claimed.
   * `404` only when the batch is unknown AND none of the entry ids
   * belong to the caller at all.
   */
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
   * MCP `ack` semantics (docs/api/mcp.md §3.4): ack by message id, no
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
  async listEntries(
    agentId: string,
    query: ListEntriesQuery,
  ): Promise<Paginated<QueueEntryDto>> {
    await this.requeueExpired(agentId);
    const { limit, offset } = this.normalizePaging(query);
    const where: { recipientAgentId: string; status?: QueueEntryStatus } = {
      recipientAgentId: agentId,
    };
    if (query.status) where.status = query.status;
    const repo = this.dataSource.getRepository(QueueEntry);
    const [rows, total] = await repo.findAndCount({
      where,
      order: { createdAt: 'ASC' },
      skip: offset,
      take: limit,
    });
    return {
      data: await this.toEntryDtos(rows),
      total,
      limit,
      offset,
    };
  }

  /**
   * MCP `inbox` semantics (docs/api/mcp.md §3.3): the caller's entries
   * with decrypted content. Read-only — it does not claim.
   */
  async inbox(
    agentId: string,
    query: ListEntriesQuery,
  ): Promise<{
    messages: InboxMessageDto[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const page = await this.listEntries(agentId, query);
    const messages = await this.toInboxMessages(
      await this.loadEntriesByIds(page.data.map((d) => d.id)),
    );
    return { messages, total: page.total, limit: page.limit, offset: page.offset };
  }

  /** Queue depth for the whole system + per agent (admin/health). */
  async queueDepth(): Promise<QueueDepth> {
    const rows: {
      agentId: string;
      handle: string;
      pending: string;
      claimed: string;
      deadLetter: string;
    }[] = await this.dataSource.query(
      `SELECT a.id AS "agentId", a.handle AS handle,
              COUNT(*) FILTER (WHERE qe.status = 'pending') AS pending,
              COUNT(*) FILTER (WHERE qe.status = 'claimed') AS claimed,
              COUNT(*) FILTER (WHERE qe.status = 'dead_letter') AS "deadLetter"
         FROM agents a
         LEFT JOIN queue_entries qe ON qe.recipient_agent_id = a.id
        GROUP BY a.id, a.handle
        ORDER BY a.handle ASC`,
    );
    const byAgent = rows.map((r) => ({
      agentId: r.agentId,
      handle: r.handle,
      pending: Number(r.pending),
      claimed: Number(r.claimed),
      deadLetter: Number(r.deadLetter),
    }));
    return {
      totalPending: byAgent.reduce((s, a) => s + a.pending, 0),
      totalClaimed: byAgent.reduce((s, a) => s + a.claimed, 0),
      totalDeadLetter: byAgent.reduce((s, a) => s + a.deadLetter, 0),
      byAgent,
    };
  }

  /** Dead-letter entries (metadata only, admin). */
  async listDeadLetter(query: ListQuery): Promise<Paginated<QueueEntryDto>> {
    const { limit, offset } = this.normalizePaging(query);
    const repo = this.dataSource.getRepository(QueueEntry);
    const [rows, total] = await repo.findAndCount({
      where: { status: QueueEntryStatus.DeadLetter },
      order: { createdAt: 'DESC' },
      skip: offset,
      take: limit,
    });
    return { data: await this.toEntryDtos(rows), total, limit, offset };
  }

  // ---- Internals ---------------------------------------------------------

  private normalizeClaimLimit(limit?: number): number {
    if (limit === undefined) return MAX_CLAIM_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CLAIM_LIMIT) {
      throw new UnprocessableEntityException(
        `limit must be an integer 1..${MAX_CLAIM_LIMIT}`,
      );
    }
    return limit;
  }

  private normalizePaging(query: ListQuery): { limit: number; offset: number } {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new UnprocessableEntityException('limit must be 1..100');
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new UnprocessableEntityException('offset must be >= 0');
    }
    return { limit, offset };
  }

  /**
   * Requeue logic operating on a transaction manager (used inside claim).
   * Same atomic `UPDATE ... RETURNING` branches as
   * {@link requeueExpired}; no audit here (claim is not the place that
   * reports dead letters — the standalone `requeueExpired` audits).
   */
  private async requeueExpiredInTx(
    manager: EntityManager,
    recipientAgentId: string,
    now: Date,
  ): Promise<RequeueResult> {
    const requeuedRows = await this.requeueExpiredBatch(
      manager,
      recipientAgentId,
      now,
      false,
    );
    const deadRows = await this.requeueExpiredBatch(
      manager,
      recipientAgentId,
      now,
      true,
    );
    for (const messageId of new Set(deadRows.map((r) => r.message_id))) {
      await this.syncDeadLetterMessage(manager, messageId);
    }
    return { requeued: requeuedRows.length, deadLettered: deadRows.length };
  }

  /**
   * One atomic requeue branch: a single conditional
   * `UPDATE ... RETURNING` that moves every claimed entry of this
   * recipient whose lease expired — to `pending` (requeue branch,
   * `attempt_count < MAX_QUEUE_ATTEMPTS`, with the same backoff as
   * `QueueService.backoffSeconds` computed in SQL) or to
   * `dead_letter` (dead-letter branch, `attempt_count >=
   * MAX_QUEUE_ATTEMPTS`). The UPDATE itself is the claim check, so
   * concurrent callers can each move an entry at most once; the
   * RETURNING rows are the authoritative result.
   */
  private async requeueExpiredBatch(
    manager: EntityManager,
    recipientAgentId: string | undefined,
    now: Date,
    deadLetter: boolean,
  ): Promise<{ id: string; message_id: string }[]> {
    if (deadLetter) {
      const recipientPredicate = recipientAgentId
        ? 'AND recipient_agent_id = $3'
        : '';
      // NOTE: for UPDATE/DELETE TypeORM returns [rows, rowCount], not
      // the rows array itself — destructure the first element.
      const [rows]: [{ id: string; message_id: string }[], number] =
        await manager.query(
          `UPDATE queue_entries
            SET status = 'dead_letter', batch_id = NULL, claimed_by = NULL,
                claimed_at = NULL, leased_until = NULL, next_retry_at = NULL
          WHERE status = 'claimed'
            AND leased_until IS NOT NULL AND leased_until <= $1
            AND attempt_count >= $2 ${recipientPredicate}
          RETURNING id, message_id`,
          recipientAgentId
            ? [now, MAX_QUEUE_ATTEMPTS, recipientAgentId]
            : [now, MAX_QUEUE_ATTEMPTS],
        );
      return rows;
    }
    const recipientPredicate = recipientAgentId
      ? 'AND recipient_agent_id = $5'
      : '';
    const [rows]: [{ id: string; message_id: string }[], number] =
      await manager.query(
        `UPDATE queue_entries
          SET status = 'pending', batch_id = NULL, claimed_by = NULL,
              claimed_at = NULL, leased_until = NULL,
              next_retry_at = $1 + make_interval(secs => LEAST($2 * power(2, greatest(0, attempt_count - 1)), $3))
        WHERE status = 'claimed'
          AND leased_until IS NOT NULL AND leased_until <= $1
          AND attempt_count < $4 ${recipientPredicate}
        RETURNING id, message_id`,
        recipientAgentId
          ? [
              now,
              REQUEUE_BACKOFF_BASE_SECONDS,
              REQUEUE_BACKOFF_MAX_SECONDS,
              MAX_QUEUE_ATTEMPTS,
              recipientAgentId,
            ]
          : [
              now,
              REQUEUE_BACKOFF_BASE_SECONDS,
              REQUEUE_BACKOFF_MAX_SECONDS,
              MAX_QUEUE_ATTEMPTS,
            ],
      );
    return rows;
  }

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
            AND status = 'claimed' AND leased_until > $4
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
          message.expiresAt = addHours(now, MESSAGE_TTL_ACKED_HOURS);
          await messageRepo.save(message);
        }
      }
    }
    return { acked, missing };
  }

  /**
   * When every entry of a message has been claimed (none pending), the
   * message is `delivered` — it was handed to all recipients' workers.
   */
  private async syncDeliveredMessage(
    manager: EntityManager,
    messageId: string,
  ): Promise<void> {
    const pending = await manager
      .getRepository(QueueEntry)
      .count({ where: { messageId, status: QueueEntryStatus.Pending } });
    if (pending !== 0) return;
    const message = await manager
      .getRepository(Message)
      .findOne({ where: { id: messageId } });
    if (message && message.status === MessageStatus.Queued) {
      message.status = MessageStatus.Delivered;
      await manager.getRepository(Message).save(message);
    }
  }

  /**
   * When every entry of a message is terminal with at least one
   * dead-lettered, the message is `dead_letter` and kept 14 days from
   * creation (so dead entries survive their full retention window).
   */
  private async syncDeadLetterMessage(
    manager: EntityManager,
    messageId: string,
  ): Promise<void> {
    const repo = manager.getRepository(QueueEntry);
    const open = await repo.count({
      where: {
        messageId,
        status: In([QueueEntryStatus.Pending, QueueEntryStatus.Claimed]),
      },
    });
    if (open !== 0) return;
    const dead = await repo.count({
      where: { messageId, status: QueueEntryStatus.DeadLetter },
    });
    if (dead === 0) return;
    const messageRepo = manager.getRepository(Message);
    const message = await messageRepo.findOne({ where: { id: messageId } });
    if (!message || message.status === MessageStatus.DeadLetter) return;
    message.status = MessageStatus.DeadLetter;
    const deadLetterExpiry = addDays(message.createdAt, DEAD_LETTER_TTL_DAYS);
    if (message.expiresAt < deadLetterExpiry) {
      message.expiresAt = deadLetterExpiry;
    }
    await messageRepo.save(message);
  }

  private async loadEntriesByIds(ids: string[]): Promise<QueueEntry[]> {
    if (ids.length === 0) return [];
    return this.dataSource
      .getRepository(QueueEntry)
      .find({ where: { id: In(ids) } });
  }

  private async toEntryDtos(entries: QueueEntry[]): Promise<QueueEntryDto[]> {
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
  private async toInboxMessages(
    entries: QueueEntry[],
  ): Promise<InboxMessageDto[]> {
    if (entries.length === 0) return [];
    const messages = await this.dataSource
      .getRepository(Message)
      .find({ where: { id: In(entries.map((e) => e.messageId)) } });
    const byId = new Map(messages.map((m) => [m.id, m]));
    const senderHandles = await this.loadHandles(
      messages.map((m) => m.senderAgentId),
    );
    const out: InboxMessageDto[] = [];
    for (const entry of entries) {
      const message = byId.get(entry.messageId);
      if (!message) continue;
      const base = {
        id: message.id,
        threadId: message.threadId,
        senderAgentId: message.senderAgentId,
        senderHandle: senderHandles.get(message.senderAgentId) ?? 'unknown',
        status: message.status,
        contentSizeBytes: message.contentSizeBytes,
        contentFormat:
          message.contentFormat ?? MessageContentFormat.LegacyText,
        contentSchemaVersion: message.contentSchemaVersion ?? null,
        correlationId: message.correlationId ?? null,
        replyToMessageId: message.replyToMessageId ?? null,
        createdAt: toIso(message.createdAt) ?? '',
        ackedAt: toIso(message.ackedAt),
        expiresAt: toIso(message.expiresAt) ?? '',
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
    return out;
  }

  private async loadHandles(agentIds: string[]): Promise<Map<string, string>> {
    const agents = await this.agents.findByIds(agentIds);
    return new Map(
      [...agents.entries()].map(([id, a]) => [id, a.handle] as [string, string]),
    );
  }

  private async auditBestEffort(input: {
    actor: string;
    actorAgentId?: string | null;
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    metadata?: Record<string, unknown> | null;
  }): Promise<void> {
    try {
      await this.audit.log(input);
    } catch (err) {
      this.logger.warn(
        `Audit log failed for ${input.action}: ${(err as Error).message}`,
      );
    }
  }
}
