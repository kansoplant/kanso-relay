import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Step E server gates (ADR-0046, gate-closure plan PR1): expand-only.
 * - delivery_attempts gains the canonical disposition projection
 *   (deferred / aborted_before_effect / proven_not_submitted /
 *   denied) so a post-claim non-evidence outcome is recorded once,
 *   with its queue effect and retry-budget restore, instead of
 *   holding canonical_pending forever. Idempotency reuses
 *   delivery_evidence_events unique (attempt_id, evidence_id); no
 *   new idempotency table.
 * - delivery_registrations gains registration_generation (backfilled
 *   from session_generation, the monotonic counter provisioning
 *   already returns) and the journal continuity anchor
 *   (id / last_seq / last_hash / updated_at) the outstanding check
 *   and admission validate monotonically.
 * - Partial index for the outstanding enumeration.
 * No existing column changes meaning; legacy rows keep NULL
 * disposition/anchor and behave exactly as before. `down` drops the
 * added columns/index only; disposition/anchor facts are lost on
 * revert, so revert only before any Step E traffic.
 */
const UP: string[] = [
  `ALTER TABLE "delivery_attempts"
     ADD COLUMN "disposition" varchar(32),
     ADD COLUMN "disposition_reason_code" varchar(64),
     ADD COLUMN "disposition_at" timestamptz,
     ADD COLUMN "disposition_next_retry_at" timestamptz,
     ADD COLUMN "disposition_attempt_count_restored"
       boolean NOT NULL DEFAULT false`,
  `ALTER TABLE "delivery_attempts"
     ADD CONSTRAINT "CHK_delivery_attempts_disposition" CHECK (
       "disposition" IS NULL OR "disposition" IN (
         'deferred', 'aborted_before_effect',
         'proven_not_submitted', 'denied')),
     ADD CONSTRAINT "CHK_delivery_attempts_disposition_shape" CHECK (
       ("disposition" IS NULL
         AND "disposition_reason_code" IS NULL
         AND "disposition_at" IS NULL
         AND "disposition_next_retry_at" IS NULL
         AND "disposition_attempt_count_restored" = false)
       OR ("disposition" IS NOT NULL
         AND "disposition_reason_code" IS NOT NULL
         AND "disposition_at" IS NOT NULL))`,
  `ALTER TABLE "delivery_registrations"
     ADD COLUMN "registration_generation" bigint,
     ADD COLUMN "journal_id" varchar(128),
     ADD COLUMN "journal_last_seq" bigint,
     ADD COLUMN "journal_last_hash" char(64),
     ADD COLUMN "journal_anchor_updated_at" timestamptz`,
  `UPDATE "delivery_registrations"
      SET "registration_generation" = "session_generation"`,
  `ALTER TABLE "delivery_registrations"
     ALTER COLUMN "registration_generation" SET NOT NULL,
     ADD CONSTRAINT "CHK_delivery_registrations_reg_generation"
       CHECK ("registration_generation" >= 1),
     ADD CONSTRAINT "CHK_delivery_registrations_anchor" CHECK (
       ("journal_id" IS NULL AND "journal_last_seq" IS NULL
         AND "journal_last_hash" IS NULL
         AND "journal_anchor_updated_at" IS NULL)
       OR ("journal_id" IS NOT NULL AND "journal_last_seq" >= 1
         AND "journal_last_hash" ~ '^[0-9a-f]{64}$'
         AND "journal_anchor_updated_at" IS NOT NULL))`,
  `CREATE INDEX "IDX_delivery_attempts_outstanding"
     ON "delivery_attempts"
       ("tenant_id", "recipient_agent_id", "registration_id")
     WHERE "closed_at" IS NULL
        OR "evidence_state" = 'accepted_to_session'`,
];

const DOWN: string[] = [
  `DROP INDEX IF EXISTS "IDX_delivery_attempts_outstanding"`,
  `ALTER TABLE "delivery_registrations"
     DROP CONSTRAINT IF EXISTS "CHK_delivery_registrations_anchor",
     DROP CONSTRAINT IF EXISTS "CHK_delivery_registrations_reg_generation",
     DROP COLUMN IF EXISTS "journal_anchor_updated_at",
     DROP COLUMN IF EXISTS "journal_last_hash",
     DROP COLUMN IF EXISTS "journal_last_seq",
     DROP COLUMN IF EXISTS "journal_id",
     DROP COLUMN IF EXISTS "registration_generation"`,
  `ALTER TABLE "delivery_attempts"
     DROP CONSTRAINT IF EXISTS
       "CHK_delivery_attempts_disposition_shape",
     DROP CONSTRAINT IF EXISTS "CHK_delivery_attempts_disposition",
     DROP COLUMN IF EXISTS "disposition_attempt_count_restored",
     DROP COLUMN IF EXISTS "disposition_next_retry_at",
     DROP COLUMN IF EXISTS "disposition_at",
     DROP COLUMN IF EXISTS "disposition_reason_code",
     DROP COLUMN IF EXISTS "disposition"`,
];

export class StepEServerGates20261231170000 implements MigrationInterface {
  name = 'StepEServerGates20261231170000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
