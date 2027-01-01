import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Registration launchId idempotency (ADR-0048, local-node runtime
 * plan v0.5 §3): expand-only.
 * - delivery_registrations gains launch_id (daemon-minted local
 *   UUID, the registration-create idempotency key) and
 *   registration_request_hash (canonical hash of the payload the
 *   launchId was first presented with). Both null on legacy rows,
 *   which keep behaving exactly as before.
 * - Partial unique index scopes launchId uniqueness to
 *   (tenant_id, node_id, recipient_agent_id, launch_id): identical
 *   replay returns the original receipt, changed payload
 *   conflicts, concurrent identical requests settle to one row.
 * No existing column changes meaning and no row is backfilled.
 * `down` drops the index/constraints/columns only; launchId
 * idempotency facts are lost on revert, so revert only before
 * any launchId traffic (a later replay would mint a fresh
 * registration instead of returning the original receipt).
 */
const UP: string[] = [
  `ALTER TABLE "delivery_registrations"
     ADD COLUMN "launch_id" uuid,
     ADD COLUMN "registration_request_hash" char(64)`,
  `ALTER TABLE "delivery_registrations"
     ADD CONSTRAINT "CHK_delivery_registrations_launch" CHECK (
       ("launch_id" IS NULL
         AND "registration_request_hash" IS NULL)
       OR ("launch_id" IS NOT NULL
         AND "registration_request_hash" IS NOT NULL
         AND "registration_request_hash" ~ '^[0-9a-f]{64}$'))`,
  `CREATE UNIQUE INDEX "UQ_delivery_registrations_launch_scope"
     ON "delivery_registrations"
       ("tenant_id", "node_id", "recipient_agent_id", "launch_id")
     WHERE "launch_id" IS NOT NULL`,
];

const DOWN: string[] = [
  `DROP INDEX IF EXISTS "UQ_delivery_registrations_launch_scope"`,
  `ALTER TABLE "delivery_registrations"
     DROP CONSTRAINT IF EXISTS "CHK_delivery_registrations_launch",
     DROP COLUMN IF EXISTS "registration_request_hash",
     DROP COLUMN IF EXISTS "launch_id"`,
];

export class RegistrationLaunchIdempotency20270101120000
  implements MigrationInterface
{
  name = 'RegistrationLaunchIdempotency20270101120000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
