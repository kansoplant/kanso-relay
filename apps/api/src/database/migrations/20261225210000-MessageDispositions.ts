import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Recipient disposition records (ADR-0031 slice 1): metadata-only
 * quarantine/reject reports from receiving adapters, one row per
 * (message, recipient agent). Down drops the table and its enums;
 * disposition history is display metadata, not message content.
 */
const UP: string[] = [
  `CREATE TYPE "message_disposition" AS ENUM ('quarantined', 'rejected')`,
  `CREATE TYPE "disposition_reason_code" AS ENUM ('untrusted_sender')`,
  `CREATE TABLE "message_dispositions" (
     "id" uuid NOT NULL DEFAULT gen_random_uuid(),
     "tenant_id" uuid NOT NULL,
     "message_id" uuid NOT NULL,
     "recipient_agent_id" uuid NOT NULL,
     "disposition" "message_disposition" NOT NULL,
     "reason_code" "disposition_reason_code" NOT NULL,
     "created_at" timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT "PK_message_dispositions" PRIMARY KEY ("id"),
     CONSTRAINT "UQ_message_dispositions_message_recipient"
       UNIQUE ("message_id", "recipient_agent_id"),
     CONSTRAINT "FK_message_dispositions_message"
       FOREIGN KEY ("message_id") REFERENCES "messages"("id")
       ON DELETE CASCADE,
     CONSTRAINT "FK_message_dispositions_recipient"
       FOREIGN KEY ("recipient_agent_id") REFERENCES "agents"("id")
       ON DELETE CASCADE
   )`,
  `CREATE INDEX "IDX_message_dispositions_message"
     ON "message_dispositions" ("message_id")`,
];

const DOWN: string[] = [
  `DROP TABLE "message_dispositions"`,
  `DROP TYPE "disposition_reason_code"`,
  `DROP TYPE "message_disposition"`,
];

export class MessageDispositions20261225210000
  implements MigrationInterface
{
  name = 'MessageDispositions20261225210000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
