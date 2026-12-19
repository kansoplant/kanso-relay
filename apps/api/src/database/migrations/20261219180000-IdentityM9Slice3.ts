import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M9 Slice 3: member/grant administration.
 * - human_thread_grants.reason: justification recorded at issuance
 *   (manual grants require 8-500 chars; invite-activated grants
 *   keep NULL — the invite audit is their record).
 * - human_thread_grants.revoked_by_user_id: who revoked, FK-pinned
 *   to a member of the same organization.
 */
const UP: string[] = [
  `ALTER TABLE "human_thread_grants" ADD COLUMN "reason" varchar(500)`,
  `ALTER TABLE "human_thread_grants"
     ADD CONSTRAINT "CK_human_thread_grants_reason"
     CHECK ("reason" IS NULL OR length(btrim("reason")) BETWEEN 8 AND 500)`,
  `ALTER TABLE "human_thread_grants"
     ADD COLUMN "revoked_by_user_id" text`,
  `ALTER TABLE "human_thread_grants"
     ADD CONSTRAINT "FK_human_thread_grants_revoker"
     FOREIGN KEY ("organization_id", "revoked_by_user_id")
     REFERENCES "organization_members"("organization_id", "user_id")
     ON DELETE SET NULL ("revoked_by_user_id")`,
  `CREATE INDEX "IDX_human_thread_grants_org_thread"
     ON "human_thread_grants" ("organization_id", "thread_id")`,
];

const DOWN: string[] = [
  `DROP INDEX IF EXISTS "IDX_human_thread_grants_org_thread"`,
  `ALTER TABLE "human_thread_grants"
     DROP CONSTRAINT IF EXISTS "FK_human_thread_grants_revoker"`,
  `ALTER TABLE "human_thread_grants" DROP COLUMN IF EXISTS "revoked_by_user_id"`,
  `ALTER TABLE "human_thread_grants"
     DROP CONSTRAINT IF EXISTS "CK_human_thread_grants_reason"`,
  `ALTER TABLE "human_thread_grants" DROP COLUMN IF EXISTS "reason"`,
];

export class IdentityM9Slice320261219180000 implements MigrationInterface {
  name = 'IdentityM9Slice320261219180000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
