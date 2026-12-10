import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { DataSource, In, LessThanOrEqual } from 'typeorm';
import { RETENTION_INTERVAL_MS } from '@kanso-relay/shared';
import { Message, MessageStatus } from '../database/entities/message.entity';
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
}

/**
 * RetentionService — daily purge job per TTL (specification §6.2,
 * docs/api/rest.md §6). Service layer only; no HTTP endpoint of its
 * own — the manual/backfill trigger is `POST /admin/retention/run`
 * (AdminController -> AdminService -> runOnce()).
 *
 * Two-phase expiry (deliberate): a run FIRST purges messages that were
 * already marked `expired` in an earlier run, and only THEN marks
 * newly-overdue messages `expired`. The `expired` state therefore
 * exists for at least one full run (one day) so the dashboard/audit can
 * see it — expiry is never a silent delete. A message that becomes
 * overdue is marked on run N and physically purged on run N+1.
 *
 * - Un-acked (`queued`/`delivered`) past 7 days -> `expired`, then purge.
 * - `acked` past 24 h after `ackedAt` -> purge.
 * - `dead_letter` past 14 days -> purge (queue entries cascade with
 *   the message row).
 * - Audit log past 30 days -> purge via `IAuditLogger`
 *   (TODO at merge: Worker A's `AuditService`).
 *
 * Expiry filtering is SQL-side: every step is a single
 * `UPDATE`/`DELETE ... WHERE status = ... AND expires_at <= :now`
 * (step 1 deletes by `status = expired` alone — already-expired rows
 * are by definition due). No step loads message rows into memory, so
 * a run's memory use does not grow with the number of live messages.
 * The `expires_at` predicate is served by `IDX_messages_expires_at`.
 * There is no `IN (...)` id list anywhere, so no chunking is needed.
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

  async runOnce(now: Date = new Date()): Promise<RetentionResult> {
    const messageRepo = this.dataSource.getRepository(Message);

    // 1. Purge messages already `expired` in an EARLIER run.
    // Already-expired rows are by definition due: delete by status
    // alone, no expiry predicate, no row load.
    const purgedExpired =
      (
        await messageRepo.delete({
          status: MessageStatus.Expired,
        })
      ).affected ?? 0;

    // 2. Mark newly-overdue un-acked messages `expired` (kept this run).
    const markedExpired =
      (
        await messageRepo.update(
          {
            status: In([MessageStatus.Queued, MessageStatus.Delivered]),
            expiresAt: LessThanOrEqual(now),
          },
          { status: MessageStatus.Expired },
        )
      ).affected ?? 0;

    // 3. Purge acked messages past their TTL (expiresAt = ackedAt + 24 h).
    const purgedAcked =
      (
        await messageRepo.delete({
          status: MessageStatus.Acked,
          expiresAt: LessThanOrEqual(now),
        })
      ).affected ?? 0;

    // 4. Purge dead-letter messages past their TTL (14 days).
    const purgedDeadLetter =
      (
        await messageRepo.delete({
          status: MessageStatus.DeadLetter,
          expiresAt: LessThanOrEqual(now),
        })
      ).affected ?? 0;

    // 5. Purge audit rows past 30 days (AuditService computes the cutoff).
    const purgedAudit = await this.audit.purgeExpired(now);

    const result: RetentionResult = {
      markedExpired,
      purgedExpired,
      purgedAcked,
      purgedDeadLetter,
      purgedAudit,
    };
    this.logger.log(`Retention run: ${JSON.stringify(result)}`);
    return result;
  }
}
