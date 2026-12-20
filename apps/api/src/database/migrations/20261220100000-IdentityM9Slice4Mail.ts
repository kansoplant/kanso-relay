import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M9 Slice 4: password-reset mail joins the transactional outbox.
 *
 * Reset mail is account-level, not tenant/invite mail, so
 * `invite_id`/`organization_id` become nullable and a CHECK pins
 * the shape per kind: invite rows always carry both, reset rows
 * carry neither. The composite invite FK stays: with both
 * columns NULL it is not checked (MATCH SIMPLE), and invite rows
 * keep full cross-tenant rejection at the database level.
 * Payload stays AES-256-GCM ciphertext (keyring
 * `v2.<keyId>...`, legacy `v1` still readable); bounded retry,
 * payload wipe on terminal states and claim leases are unchanged,
 * so a restart neither loses nor duplicates mail beyond the
 * at-least-once claim semantics already in place.
 */
const UP: string[] = [
  `ALTER TABLE "identity_mail_outbox"
     ALTER COLUMN "invite_id" DROP NOT NULL,
     ALTER COLUMN "organization_id" DROP NOT NULL`,
  `ALTER TABLE "identity_mail_outbox"
     DROP CONSTRAINT "CK_identity_mail_outbox_kind"`,
  `ALTER TABLE "identity_mail_outbox"
     ADD CONSTRAINT "CK_identity_mail_outbox_kind"
       CHECK ("kind" IN ('invite', 'password-reset')),
     ADD CONSTRAINT "CK_identity_mail_outbox_shape"
       CHECK (("kind" = 'invite'
               AND "invite_id" IS NOT NULL
               AND "organization_id" IS NOT NULL)
              OR ("kind" = 'password-reset'
               AND "invite_id" IS NULL
               AND "organization_id" IS NULL))`,
  `CREATE INDEX "IDX_identity_mail_outbox_reset_recipient"
     ON "identity_mail_outbox" ("kind", "recipient_email", "status")`,
];

const DOWN: string[] = [
  `DROP INDEX IF EXISTS "IDX_identity_mail_outbox_reset_recipient"`,
  // Reset rows cannot exist in the Slice 2 shape; dropping them is
  // the documented rollback cost (links already mailed stay valid
  // at the provider, only undelivered rows are discarded).
  `DELETE FROM "identity_mail_outbox" WHERE "kind" = 'password-reset'`,
  `ALTER TABLE "identity_mail_outbox"
     DROP CONSTRAINT "CK_identity_mail_outbox_shape",
     DROP CONSTRAINT "CK_identity_mail_outbox_kind"`,
  `ALTER TABLE "identity_mail_outbox"
     ALTER COLUMN "invite_id" SET NOT NULL,
     ALTER COLUMN "organization_id" SET NOT NULL`,
  `ALTER TABLE "identity_mail_outbox"
     ADD CONSTRAINT "CK_identity_mail_outbox_kind"
       CHECK ("kind" IN ('invite'))`,
];

export class IdentityM9Slice4Mail20261220100000
  implements MigrationInterface {
  name = 'IdentityM9Slice4Mail20261220100000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
