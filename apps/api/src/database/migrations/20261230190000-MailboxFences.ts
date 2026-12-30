import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Recipient mailbox fence (ADR-0044): one row per
 * (tenant, recipient), reused across epochs. Expand-only: one new
 * empty table, no existing column changes meaning, no backfill —
 * recipients without a row are unfenced and behave exactly as
 * before. The composite FK to agents(id, tenant_id) cascades so a
 * deleted recipient never leaves a fence behind. `down` drops the
 * table; fences are short-lived trial state, so dropping loses no
 * message data, but an operator should release/expire live fences
 * before reverting.
 */
const UP: string[] = [
  `CREATE TABLE "mailbox_fences" (
     "id" uuid NOT NULL DEFAULT gen_random_uuid(),
     "tenant_id" uuid NOT NULL,
     "recipient_agent_id" uuid NOT NULL,
     "epoch" bigint NOT NULL DEFAULT 1,
     "state" varchar(16) NOT NULL DEFAULT 'open',
     "allowed_sender_agent_id" uuid NOT NULL,
     "allowed_idempotency_key" varchar(128) NOT NULL,
     "consumed_message_id" uuid,
     "expires_at" timestamptz NOT NULL,
     "created_at" timestamptz NOT NULL DEFAULT now(),
     "updated_at" timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT "PK_mailbox_fences" PRIMARY KEY ("id"),
     CONSTRAINT "UQ_mailbox_fences_tenant_recipient"
       UNIQUE ("tenant_id", "recipient_agent_id"),
     CONSTRAINT "CHK_mailbox_fences_state"
       CHECK ("state" IN ('open', 'sealed', 'released')),
     CONSTRAINT "CHK_mailbox_fences_epoch" CHECK ("epoch" >= 1),
     CONSTRAINT "FK_mailbox_fences_recipient" FOREIGN KEY
       ("recipient_agent_id", "tenant_id")
       REFERENCES "agents" ("id", "tenant_id") ON DELETE CASCADE
   )`,
];

const DOWN: string[] = [`DROP TABLE IF EXISTS "mailbox_fences"`];

export class MailboxFences20261230190000 implements MigrationInterface {
  name = 'MailboxFences20261230190000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
