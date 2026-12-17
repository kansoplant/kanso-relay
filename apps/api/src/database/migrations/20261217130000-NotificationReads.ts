import { MigrationInterface, QueryRunner } from 'typeorm';
/** M8.5 Slice 5: per-identity notification read markers (not delivery ACK). */
export class NotificationReads20261217130000 implements MigrationInterface {
  name = 'NotificationReads20261217130000';
  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "notification_reads" ("id" uuid NOT NULL DEFAULT gen_random_uuid(),"agent_id" uuid NOT NULL,"notification_key" varchar(255) NOT NULL,"read_at" timestamptz NOT NULL,"created_at" timestamptz NOT NULL DEFAULT now(),CONSTRAINT "PK_notification_reads" PRIMARY KEY ("id"),CONSTRAINT "UQ_notification_reads_agent_key" UNIQUE ("agent_id","notification_key"),CONSTRAINT "FK_notification_reads_agent" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE)`);
    await q.query(`CREATE INDEX "IDX_notification_reads_agent" ON "notification_reads" ("agent_id")`);
  }
  async down(q: QueryRunner): Promise<void> { await q.query(`DROP TABLE "notification_reads"`); }
}
