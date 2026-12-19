import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M9 Slice 3 review follow-up: session-revoke reconcile hardening.
 *
 * 1. The open-operation scope moves from org + actor + target to
 *    org + target, so any currently-authorized manager can resume
 *    an operation stranded by an originator who lost authority.
 *    `actor_user_id` remains the originator for the audit trail.
 * 2. `session_id_hashes` durably snapshots (hashed) the session
 *    ids present at begin, unioned on resume. The completion
 *    count is snapshot-minus-still-present, so a progress/fail
 *    write outage after a provider revoke cannot lose it.
 */
const UP: string[] = [
  `ALTER TABLE "identity_session_revoke_operations"
     ADD COLUMN "session_id_hashes" text[] NOT NULL DEFAULT '{}'`,
  `DROP INDEX IF EXISTS "UQ_identity_session_revoke_operations_open"`,
  `CREATE UNIQUE INDEX "UQ_identity_session_revoke_operations_open"
     ON "identity_session_revoke_operations"
       ("organization_id", "target_user_id")
     WHERE "status" IN ('pending', 'failed')`,
];

const DOWN: string[] = [
  `DROP INDEX IF EXISTS "UQ_identity_session_revoke_operations_open"`,
  `CREATE UNIQUE INDEX "UQ_identity_session_revoke_operations_open"
     ON "identity_session_revoke_operations"
       ("organization_id", "actor_user_id", "target_user_id")
     WHERE "status" IN ('pending', 'failed')`,
  `ALTER TABLE "identity_session_revoke_operations"
     DROP COLUMN IF EXISTS "session_id_hashes"`,
];

export class IdentitySessionRevokeReconcile20261219210000
  implements MigrationInterface {
  name = 'IdentitySessionRevokeReconcile20261219210000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
