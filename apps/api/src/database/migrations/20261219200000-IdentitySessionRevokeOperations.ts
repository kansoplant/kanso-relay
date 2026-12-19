import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M9 Slice 3 follow-up: durable session-revoke operations.
 *
 * Provider session revocation cannot join the store transaction, so
 * the intent/completion audit pair alone strands a half-finished
 * revoke: a partial provider failure or a failed completion audit
 * leaves no record a retry can reconcile against. This table is
 * that record — one open (pending/failed) operation per
 * organization + actor + target, carrying the revoked count
 * recorded as provider revokes land, the attempt count and the
 * last error. A retry POST resumes the open operation and
 * completes it exactly once; completed rows are the durable
 * pairing for the intent/completion audits (id = intentId).
 */
const UP: string[] = [
  `CREATE TABLE "identity_session_revoke_operations" (
    "id" uuid NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" uuid NOT NULL,
    "actor_user_id" text NOT NULL,
    "target_user_id" text NOT NULL,
    "status" varchar(16) NOT NULL DEFAULT 'pending',
    "reason" varchar(500),
    "revoked_count" integer NOT NULL DEFAULT 0,
    "attempts" integer NOT NULL DEFAULT 1,
    "last_error" varchar(500),
    "created_at" timestamptz NOT NULL DEFAULT now(),
    "updated_at" timestamptz NOT NULL DEFAULT now(),
    "completed_at" timestamptz,
    CONSTRAINT "PK_identity_session_revoke_operations" PRIMARY KEY ("id"),
    CONSTRAINT "FK_identity_session_revoke_operations_org"
      FOREIGN KEY ("organization_id")
      REFERENCES "organizations"("id") ON DELETE CASCADE,
    CONSTRAINT "FK_identity_session_revoke_operations_actor"
      FOREIGN KEY ("organization_id", "actor_user_id")
      REFERENCES "organization_members"("organization_id", "user_id")
      ON DELETE CASCADE,
    CONSTRAINT "FK_identity_session_revoke_operations_target"
      FOREIGN KEY ("organization_id", "target_user_id")
      REFERENCES "organization_members"("organization_id", "user_id")
      ON DELETE CASCADE,
    CONSTRAINT "CK_identity_session_revoke_operations_status"
      CHECK ("status" IN ('pending', 'failed', 'completed')),
    CONSTRAINT "CK_identity_session_revoke_operations_counts"
      CHECK ("revoked_count" >= 0 AND "attempts" >= 1),
    CONSTRAINT "CK_identity_session_revoke_operations_not_self"
      CHECK ("actor_user_id" <> "target_user_id"),
    CONSTRAINT "CK_identity_session_revoke_operations_completed"
      CHECK (("status" = 'completed') = ("completed_at" IS NOT NULL)))`,
  // At most one open operation per org + actor + target: the
  // database backstop behind begin's reuse-or-create.
  `CREATE UNIQUE INDEX "UQ_identity_session_revoke_operations_open"
     ON "identity_session_revoke_operations"
       ("organization_id", "actor_user_id", "target_user_id")
     WHERE "status" IN ('pending', 'failed')`,
  `CREATE INDEX "IDX_identity_session_revoke_operations_target"
     ON "identity_session_revoke_operations"
       ("organization_id", "target_user_id", "created_at")`,
];

const DOWN: string[] = [
  `DROP TABLE IF EXISTS "identity_session_revoke_operations"`,
];

export class IdentitySessionRevokeOperations20261219200000
  implements MigrationInterface {
  name = 'IdentitySessionRevokeOperations20261219200000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
