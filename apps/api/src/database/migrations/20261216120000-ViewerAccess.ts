import { MigrationInterface, QueryRunner } from 'typeorm';

export class ViewerAccess20261216120000 implements MigrationInterface {
  name = 'ViewerAccess20261216120000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "viewer_tokens" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "agent_id" uuid NOT NULL,
        "token_hash" char(64) NOT NULL,
        "token_prefix" varchar(12) NOT NULL,
        "revoked_at" timestamptz,
        "expires_at" timestamptz,
        "last_used_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_viewer_tokens" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_viewer_tokens_token_hash" UNIQUE ("token_hash"),
        CONSTRAINT "FK_viewer_tokens_agent" FOREIGN KEY ("agent_id")
          REFERENCES "agents"("id") ON DELETE CASCADE
      )`);
    await queryRunner.query(`CREATE INDEX "IDX_viewer_tokens_agent_id" ON "viewer_tokens" ("agent_id")`);
    await queryRunner.query(`CREATE INDEX "IDX_viewer_tokens_expires_at" ON "viewer_tokens" ("expires_at")`);
    await queryRunner.query(`
      CREATE TABLE "viewer_thread_grants" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "viewer_token_id" uuid NOT NULL,
        "thread_id" uuid NOT NULL,
        "granted_by_agent_id" uuid,
        "reason" varchar(500) NOT NULL,
        "expires_at" timestamptz,
        "revoked_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_viewer_thread_grants" PRIMARY KEY ("id"),
        CONSTRAINT "FK_viewer_grants_token" FOREIGN KEY ("viewer_token_id")
          REFERENCES "viewer_tokens"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_viewer_grants_thread" FOREIGN KEY ("thread_id")
          REFERENCES "threads"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_viewer_grants_actor" FOREIGN KEY ("granted_by_agent_id")
          REFERENCES "agents"("id") ON DELETE SET NULL,
        CONSTRAINT "CHK_viewer_grants_reason" CHECK (length(btrim("reason")) BETWEEN 8 AND 500)
      )`);
    await queryRunner.query(`CREATE INDEX "IDX_viewer_grants_token_thread" ON "viewer_thread_grants" ("viewer_token_id", "thread_id")`);
    await queryRunner.query(`CREATE INDEX "IDX_viewer_grants_thread" ON "viewer_thread_grants" ("thread_id")`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_viewer_grants_active" ON "viewer_thread_grants" ("viewer_token_id", "thread_id") WHERE "revoked_at" IS NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM "viewer_thread_grants") OR
           EXISTS (SELECT 1 FROM "viewer_tokens") THEN
          RAISE EXCEPTION 'cannot revert ViewerAccess while viewer access rows exist';
        END IF;
      END $$`);
    await queryRunner.query(`DROP TABLE "viewer_thread_grants"`);
    await queryRunner.query(`DROP TABLE "viewer_tokens"`);
  }
}
