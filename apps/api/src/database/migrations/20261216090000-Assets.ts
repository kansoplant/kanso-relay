import { MigrationInterface, QueryRunner } from 'typeorm';

export class Assets20261216090000 implements MigrationInterface {
  name = 'Assets20261216090000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "assets" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "owner_agent_id" uuid NOT NULL,
        "filename" varchar(255) NOT NULL,
        "declared_mime_type" varchar(128) NOT NULL,
        "detected_mime_type" varchar(128),
        "size_bytes" bigint NOT NULL,
        "sha256" varchar(64) NOT NULL,
        "status" varchar(32) NOT NULL DEFAULT 'uploading',
        "chunk_size_bytes" integer NOT NULL,
        "total_chunks" integer NOT NULL,
        "received_chunks" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "storage_key" varchar(512),
        "encryption_key_id" varchar(64),
        "encryption_nonce" bytea,
        "width" integer,
        "height" integer,
        "attached_at" timestamptz,
        "expires_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PK_assets" PRIMARY KEY ("id"),
        CONSTRAINT "FK_assets_owner" FOREIGN KEY ("owner_agent_id") REFERENCES "agents"("id") ON DELETE CASCADE,
        CONSTRAINT "CHK_assets_size" CHECK ("size_bytes" >= 1 AND "size_bytes" <= 52428800),
        CONSTRAINT "CHK_assets_status" CHECK ("status" IN ('uploading','completing','ready','failed','expired'))
      )`);
    await queryRunner.query(`CREATE INDEX "IDX_assets_owner_status" ON "assets" ("owner_agent_id","status")`);
    await queryRunner.query(`CREATE INDEX "IDX_assets_expires_at" ON "assets" ("expires_at")`);
    await queryRunner.query(`
      CREATE TABLE "message_assets" (
        "message_id" uuid NOT NULL,
        "asset_id" uuid NOT NULL,
        "position" integer NOT NULL,
        CONSTRAINT "PK_message_assets" PRIMARY KEY ("message_id","asset_id"),
        CONSTRAINT "FK_message_assets_message" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE,
        CONSTRAINT "FK_message_assets_asset" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT
      )`);
    await queryRunner.query(`CREATE INDEX "IDX_message_assets_asset" ON "message_assets" ("asset_id")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM "assets") THEN
          RAISE EXCEPTION 'cannot revert Assets while asset rows exist';
        END IF;
      END $$`);
    await queryRunner.query(`DROP TABLE IF EXISTS "message_assets"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "assets"`);
  }
}
