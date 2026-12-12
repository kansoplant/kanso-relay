import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Migration — `messages.expired_at` (Review V2 finding 6.4).
 *
 * Retention is two-phase: a run marks overdue un-acked messages
 * `expired`, a later run purges them, so the `expired` state is
 * visible for at least one full run (one day) instead of being a
 * silent delete. Before this column the purge step deleted by
 * `status = 'expired'` alone, so an overlapping second run could
 * purge a row the first run had marked seconds earlier.
 *
 * `expired_at` records when the row was marked. The purge step only
 * deletes rows whose `expired_at` is at least one retention interval
 * old. The column is nullable for backward compatibility: rows marked
 * `expired` before this migration have `expired_at IS NULL` and are
 * still purgeable (they were marked in an earlier run by definition).
 *
 * Reversible: `down` drops the index and the column.
 */
export class MessageExpiredAt20261212090000 implements MigrationInterface {
  name = 'MessageExpiredAt20261212090000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "messages" ADD COLUMN "expired_at" TIMESTAMPTZ`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_messages_status_expired_at" ON "messages" ("status", "expired_at")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_messages_status_expired_at"`,
    );
    await queryRunner.query(
      `ALTER TABLE "messages" DROP COLUMN IF EXISTS "expired_at"`,
    );
  }
}
