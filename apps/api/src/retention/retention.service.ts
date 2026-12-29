import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { DataSource, EntityManager, In, LessThanOrEqual } from 'typeorm';
import { RETENTION_INTERVAL_MS } from '@kanso-relay/shared';
import { AssetsService } from '../assets/assets.service';
import { Message, MessageStatus } from '../database/entities/message.entity';
import {
  expireDecisionQueueEntries,
  expireOverdueDecisions,
  purgeDecisionArtifacts,
} from '../decisions/decision-retention';
import {
  AUDIT_LOGGER,
  IAuditLogger,
} from '../ports/policy-audit.port';

export interface RetentionResult {
  /** Newly-expired messages marked `expired` in this run (kept, not purged). */
  markedExpired: number;
  /** Messages already `expired` in an earlier run, now physically purged. */
  purgedExpired: number;
  /** Acked messages past their 24 h TTL, purged. */
  purgedAcked: number;
  /** Dead-letter messages past their 14 d TTL, purged. */
  purgedDeadLetter: number;
  /** Audit rows past their 30 d TTL, purged. */
  purgedAudit: number;
  /** Decision cards transitioned pending -> expired in this run. */
  decisionExpired: number;
  /** Decision artifact sets purged past their guarantee horizon. */
  decisionArtifactsPurged: number;
  /** Decision queue entries expired by transport TTL (artifacts kept). */
  decisionQueueEntriesExpired: number;
  expiredAssets: number;
  /** Attached assets deleted after their last message link was purged. */
  orphanedAssets: number;
  /**
   * True when another retention run held the execution lock and this
   * run did nothing (Review V2 6.4). All counts are 0 in that case;
   * the run that holds the lock covers the same work.
   */
  skipped: boolean;
}

/**
 * Advisory-lock key serialising retention runs across processes
 * (Review V2 6.4). The global timer run takes it EXCLUSIVELY
 * (`pg_try_advisory_xact_lock`); a tenant-scoped manual run takes it
 * SHARED (`pg_try_advisory_xact_lock_shared`) plus an exclusive
 * per-tenant key. Global therefore excludes every tenant run and
 * vice versa, while manual runs for different tenants may proceed
 * in parallel and same-tenant manual runs still exclude each other.
 * All locks are transaction-scoped, so commit/rollback releases
 * them — there is no unlock path to forget.
 */
export const RETENTION_LOCK_KEY = 'kanso-relay:retention';

/**
 * Minimum age of the `expired` mark before the row may be purged:
 * one full retention interval, so the `expired` state is visible for
 * at least one run (one day) even if runs are triggered back to back
 * (Review V2 6.4).
 */
export const EXPIRED_PURGE_MIN_AGE_MS = RETENTION_INTERVAL_MS;

/**
 * RetentionService — daily purge job per TTL (specification §6.2,
 * docs/api/rest.md §6). Service layer only; no HTTP endpoint of its
 * own — the manual/backfill trigger is `POST /admin/retention/run`
 * (AdminController -> AdminService -> runOnce()).
 *
 * Two-phase expiry (deliberate): a run FIRST purges messages that were
 * already marked `expired` in an earlier run, and only THEN marks
 * newly-overdue messages `expired` (stamping `expired_at`). The
 * `expired` state therefore exists for at least one full run (one
 * day) so the dashboard/audit can see it — expiry is never a silent
 * delete. A message that becomes overdue is marked on run N and
 * physically purged on a run at least one interval later.
 *
 * Overlap safety (Review V2 6.4), two independent guards:
 * - Execution lock: the whole run executes in one transaction holding
 *   advisory try-locks (global exclusive; tenant manual shared +
 *   per-tenant exclusive — see RETENTION_LOCK_KEY). A concurrent run
 *   that conflicts (timer + manual trigger, same-tenant manual runs,
 *   or a second API instance) does not queue up behind it — it
 *   returns immediately with `skipped: true` and zero counts.
 * - Minimum mark age: the purge step only deletes `expired` rows
 *   whose `expired_at` is at least `EXPIRED_PURGE_MIN_AGE_MS` old
 *   (rows marked before the `expired_at` migration have it NULL and
 *   remain purgeable). Even a run that somehow bypassed the lock
 *   cannot purge a row another run just marked.
 *
 * - Un-acked (`queued`/`delivered`) past 7 days -> `expired`, then purge.
 * - `acked` past 24 h after `ackedAt` -> purge.
 * - `dead_letter` past 14 days -> purge (queue entries cascade with
 *   the message row).
 * - Audit log past 30 days -> purge via `IAuditLogger`.
 *
 * Expiry filtering is SQL-side: every step is a single
 * `UPDATE`/`DELETE ... WHERE status = ... AND expires_at <= :now`
 * (step 1 filters on `status = expired` + the `expired_at` age
 * guard). No step loads message rows into memory, so a run's memory
 * use does not grow with the number of live messages. The
 * `expires_at` predicate is served by `IDX_messages_expires_at`, the
 * purge predicate by `IDX_messages_status_expired_at`. There is no
 * `IN (...)` id list anywhere, so no chunking is needed.
 *
 * Scheduling: `@nestjs/schedule` is NOT installed (and no new
 * dependency may be added in this task), so the daily run uses a plain
 * `setInterval` started in `onModuleInit`. The timer resets on
 * restart (see docs/deployment/operations.md §7.3); the admin
 * endpoint is the manual backfill trigger. `runOnce()` is public so
 * tests and admin tooling can trigger a run directly.
 */
@Injectable()
export class RetentionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RetentionService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly dataSource: DataSource,
    @Inject(AUDIT_LOGGER) private readonly audit: IAuditLogger,
    @Optional() private readonly assets?: AssetsService,
  ) {}

  onModuleInit(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.runOnce().catch((err: Error) => {
        this.logger.error(`Retention run failed: ${err.message}`);
      });
    }, RETENTION_INTERVAL_MS);
    // Do not keep the process alive just for the daily timer.
    this.timer.unref();
  }

  onModuleDestroy(): void {
    this.stop();
  }

  /** Stop the daily timer (tests / shutdown). */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce(now: Date = new Date(), tenantId?: string): Promise<RetentionResult> {
    // No tenantId is the internal system timer (all tenants, counts
    // never exposed); a tenant admin trigger passes its tenant and
    // may only mark/delete/count that tenant's rows.
    const scope = tenantId ? { tenantId } : {};
    const result = await this.dataSource.transaction(
      async (manager): Promise<RetentionResult> => {
        // Execution locks (6.4): try-lock, never wait, transaction-
        // scoped. Global = exclusive on the shared key. Tenant manual
        // = shared on the shared key (conflicts with global's
        // exclusive, not with other tenants) + exclusive on its own
        // tenant key (conflicts with same-tenant manual runs). Lock
        // order is always shared-key first, so no lock-order cycle;
        // a failed second try-lock just ends the transaction, which
        // releases the shared lock taken first.
        const tryLock = async (
          shared: boolean,
          key: string,
        ): Promise<boolean> => {
          const fn = shared
            ? 'pg_try_advisory_xact_lock_shared'
            : 'pg_try_advisory_xact_lock';
          const rows: { locked: boolean }[] = await manager.query(
            `SELECT ${fn}(hashtext($1)::bigint) AS locked`,
            [key],
          );
          return rows[0]?.locked === true;
        };
        const locked = tenantId
          ? (await tryLock(true, RETENTION_LOCK_KEY)) &&
            (await tryLock(false, `${RETENTION_LOCK_KEY}:${tenantId}`))
          : await tryLock(false, RETENTION_LOCK_KEY);
        if (!locked) {
          return {
            markedExpired: 0,
            purgedExpired: 0,
            purgedAcked: 0,
            purgedDeadLetter: 0,
            purgedAudit: 0,
            decisionExpired: 0,
            decisionArtifactsPurged: 0,
            decisionQueueEntriesExpired: 0,
            expiredAssets: 0,
            orphanedAssets: 0,
            skipped: true,
          };
        }

        const messageRepo = manager.getRepository(Message);

        // 0. Decision cards first: expire overdue pending cards
        // (tombstone written), then purge artifacts only past the
        // 90-day/7-day guarantee. Generic TTL steps below can never
        // delete a decision artifact early (guarantee expiry +
        // RESTRICT FKs), and purged artifacts are already gone.
        const decisionExpired = await expireOverdueDecisions(
          manager, now, tenantId,
        );
        const decisionArtifactsPurged = await purgeDecisionArtifacts(
          manager, now, tenantId,
        );
        // Transport TTL still applies to the queue entries of
        // decision messages (unacked 7d / acked 24h / dead 14d);
        // only the entry rows go, artifacts keep their guarantee.
        const decisionQueueEntriesExpired =
          await expireDecisionQueueEntries(manager, now, tenantId);

        // 1. Purge messages marked `expired` at least one retention
        // interval ago. `expired_at IS NULL` rows were marked before
        // the column existed (an earlier run by definition) and stay
        // purgeable; freshly marked rows are never deleted here.
        const purgeCutoff = new Date(now.getTime() - EXPIRED_PURGE_MIN_AGE_MS);
        const purgedExpired = await this.purgeMessages(manager, {
          status: MessageStatus.Expired,
          tenantId,
          expiredBefore: purgeCutoff,
        });

        // 2. Mark newly-overdue un-acked messages `expired`, stamping
        // `expired_at` (kept this run and for one full interval).
        const markedExpired =
          (
            await messageRepo.update(
              {
                ...scope,
                status: In([MessageStatus.Queued, MessageStatus.Delivered]),
                expiresAt: LessThanOrEqual(now),
              },
              { status: MessageStatus.Expired, expiredAt: now },
            )
          ).affected ?? 0;

        // 3. Purge acked messages past their TTL (expiresAt = ackedAt + 24 h).
        const purgedAcked = await this.purgeMessages(manager, {
          status: MessageStatus.Acked,
          tenantId,
          expiresBefore: now,
        });

        // 4. Purge dead-letter messages past their TTL (14 days).
        const purgedDeadLetter = await this.purgeMessages(manager, {
          status: MessageStatus.DeadLetter,
          tenantId,
          expiresBefore: now,
        });

        // 5. Purge audit rows past 30 days (AuditService computes the
        // cutoff). This runs on the audit module's own connection,
        // inside the lock's scope but outside this transaction; it is
        // a single idempotent DELETE of rows past their TTL, so it
        // stays correct even if this transaction were to roll back.
        const purgedAudit = await this.audit.purgeExpired(now, tenantId);

        return {
          markedExpired,
          purgedExpired,
          purgedAcked,
          purgedDeadLetter,
          purgedAudit,
          decisionExpired,
          decisionArtifactsPurged,
          decisionQueueEntriesExpired,
          expiredAssets: 0,
          orphanedAssets: 0,
          skipped: false,
        };
      },
    );
    if (!result.skipped && this.assets) {
      const cleanup = await this.assets.cleanupExpired(now, tenantId);
      result.expiredAssets = cleanup.expiredAssets;
      result.orphanedAssets = cleanup.orphanedAssets;
    }
    if (result.skipped) {
      this.logger.warn(
        'Retention run skipped: another run holds the execution lock',
      );
    } else {
      this.logger.log(`Retention run: ${JSON.stringify(result)}`);
    }
    return result;
  }

  /**
   * Physical purge for one terminal status. Messages with S1
   * delivery attempts are skipped: admission evidence, in_doubt
   * holds and dedupe keys must outlive transport TTL until an
   * evidence-retention policy is decided (S1 §10.3); the RESTRICT
   * FKs are the backstop, this guard keeps the run from failing.
   */
  private async purgeMessages(
    manager: EntityManager,
    opts: {
      status: MessageStatus;
      tenantId?: string;
      expiresBefore?: Date;
      expiredBefore?: Date;
    },
  ): Promise<number> {
    const [, affected]: [unknown, number] = await manager.query(
      `DELETE FROM messages m
        WHERE m.status = $1
          AND ($2::uuid IS NULL OR m.tenant_id = $2)
          AND ($3::timestamptz IS NULL OR m.expires_at <= $3)
          AND ($4::timestamptz IS NULL OR m.expired_at IS NULL
               OR m.expired_at <= $4)
          AND NOT EXISTS (SELECT 1 FROM delivery_attempts da
                           WHERE da.message_id = m.id)`,
      [
        opts.status,
        opts.tenantId ?? null,
        opts.expiresBefore ?? null,
        opts.expiredBefore ?? null,
      ],
    );
    return affected ?? 0;
  }
}
