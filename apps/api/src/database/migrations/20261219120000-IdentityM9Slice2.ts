import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M9 Slice 2: invite acceptance + transactional mail outbox.
 *
 * - identity_mail_outbox: invite mail written in the same
 *   transaction as invite + token hash + grants + audit. Payload
 *   is the AES-256-GCM-encrypted action URL (IDENTITY_OUTBOX_KEY);
 *   raw tokens are never stored. Bounded retry + visible status.
 * - identity_invite_bindings: one-time server-bound binding for
 *   the Google accept flow (secret hash only, 10-minute TTL).
 * - human_invite_grants.expires_at: optional grant expiry carried
 *   into human_thread_grants on accept.
 * - Unique token_hash lookup index on human_invites.
 * Composite FKs pin outbox/binding rows to the invite's tenant.
 */
const UP: string[] = [
  `CREATE TABLE "identity_mail_outbox" (
    "id" uuid NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" uuid NOT NULL, "invite_id" uuid NOT NULL,
    "kind" varchar(32) NOT NULL DEFAULT 'invite',
    "recipient_email" varchar(320) NOT NULL,
    "payload_ciphertext" text,
    "status" varchar(16) NOT NULL DEFAULT 'pending',
    "attempts" integer NOT NULL DEFAULT 0,
    "max_attempts" integer NOT NULL DEFAULT 5,
    "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
    "last_error_code" varchar(64), "sent_at" timestamptz,
    "created_at" timestamptz NOT NULL DEFAULT now(),
    "updated_at" timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT "PK_identity_mail_outbox" PRIMARY KEY ("id"),
    CONSTRAINT "FK_identity_mail_outbox_invite"
      FOREIGN KEY ("invite_id", "organization_id")
      REFERENCES "human_invites"("id", "organization_id") ON DELETE CASCADE,
    CONSTRAINT "CK_identity_mail_outbox_status"
      CHECK ("status" IN ('pending','sending','sent','failed','cancelled')),
    CONSTRAINT "CK_identity_mail_outbox_kind" CHECK ("kind" IN ('invite')),
    CONSTRAINT "CK_identity_mail_outbox_attempts"
      CHECK ("attempts" >= 0 AND "max_attempts" BETWEEN 1 AND 20
             AND "attempts" <= "max_attempts"),
    CONSTRAINT "CK_identity_mail_outbox_payload"
      CHECK ("status" NOT IN ('sent','failed','cancelled')
             OR "payload_ciphertext" IS NULL))`,
  `CREATE INDEX "IDX_identity_mail_outbox_due"
     ON "identity_mail_outbox" ("status", "next_attempt_at")`,
  `CREATE INDEX "IDX_identity_mail_outbox_invite"
     ON "identity_mail_outbox" ("invite_id", "created_at" DESC)`,
  `CREATE UNIQUE INDEX "UQ_identity_mail_outbox_active_invite"
     ON "identity_mail_outbox" ("invite_id", "kind")
     WHERE "status" IN ('pending','sending')`,
  `CREATE TABLE "identity_invite_bindings" (
    "id" uuid NOT NULL DEFAULT gen_random_uuid(),
    "invite_id" uuid NOT NULL, "organization_id" uuid NOT NULL,
    "secret_hash" varchar(128) NOT NULL,
    "expires_at" timestamptz NOT NULL, "consumed_at" timestamptz,
    "created_at" timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT "PK_identity_invite_bindings" PRIMARY KEY ("id"),
    CONSTRAINT "UQ_identity_invite_bindings_secret" UNIQUE ("secret_hash"),
    CONSTRAINT "FK_identity_invite_bindings_invite"
      FOREIGN KEY ("invite_id", "organization_id")
      REFERENCES "human_invites"("id", "organization_id") ON DELETE CASCADE)`,
  `CREATE INDEX "IDX_identity_invite_bindings_invite"
     ON "identity_invite_bindings" ("invite_id")`,
  `ALTER TABLE "human_invite_grants"
     ADD COLUMN "expires_at" timestamptz`,
  `CREATE UNIQUE INDEX "UQ_human_invites_token_hash"
     ON "human_invites" ("token_hash")`,
];

const DOWN: string[] = [
  `DROP INDEX IF EXISTS "UQ_human_invites_token_hash"`,
  `ALTER TABLE "human_invite_grants" DROP COLUMN IF EXISTS "expires_at"`,
  `DROP TABLE IF EXISTS "identity_invite_bindings"`,
  `DROP TABLE IF EXISTS "identity_mail_outbox"`,
];

export class IdentityM9Slice220261219120000 implements MigrationInterface {
  name = 'IdentityM9Slice220261219120000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
