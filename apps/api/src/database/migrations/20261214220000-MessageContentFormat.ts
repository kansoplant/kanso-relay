import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Migration — M6 canonical typed-message storage discriminator.
 *
 * Expand step only: additive columns, no rewrite of encrypted rows.
 * Existing rows default to `legacy_text`, so old code can ignore the
 * new columns and dual-read code can distinguish legacy plaintext from
 * canonical v1 envelope JSON inside the same ciphertext column.
 * Correlation/reply UUIDs are queryable metadata; parts/extensions
 * stay encrypted and are never stored as plaintext JSON columns.
 *
 * Reversible on legacy-only data. `down` refuses to drop the
 * discriminator while canonical rows exist: rolling back then would
 * make canonical ciphertext indistinguishable from legacy text. Stop
 * canonical writes and purge/expire canonical rows (or forward-fix)
 * before reverting.
 */
export class MessageContentFormat20261214220000
  implements MigrationInterface
{
  name = 'MessageContentFormat20261214220000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "messages"
        ADD COLUMN "content_format" varchar(32) NOT NULL DEFAULT 'legacy_text',
        ADD COLUMN "content_schema_version" integer,
        ADD COLUMN "correlation_id" uuid,
        ADD COLUMN "reply_to_message_id" uuid
    `);
    await queryRunner.query(`
      ALTER TABLE "messages"
        ADD CONSTRAINT "CHK_messages_content_format"
          CHECK ("content_format" IN ('legacy_text', 'canonical_v1')),
        ADD CONSTRAINT "CHK_messages_content_schema_version"
          CHECK (
            ("content_format" = 'legacy_text' AND "content_schema_version" IS NULL)
            OR ("content_format" = 'canonical_v1' AND "content_schema_version" = 1)
          )
    `);
    await queryRunner.query(`
      CREATE INDEX "IDX_messages_correlation_id"
        ON "messages" ("correlation_id")
        WHERE "correlation_id" IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX "IDX_messages_reply_to_message_id"
        ON "messages" ("reply_to_message_id")
        WHERE "reply_to_message_id" IS NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM "messages" WHERE "content_format" = 'canonical_v1'
        ) THEN
          RAISE EXCEPTION
            'cannot revert MessageContentFormat while canonical_v1 rows exist';
        END IF;
      END $$
    `);
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_messages_reply_to_message_id"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_messages_correlation_id"`,
    );
    await queryRunner.query(`
      ALTER TABLE "messages"
        DROP CONSTRAINT IF EXISTS "CHK_messages_content_schema_version",
        DROP CONSTRAINT IF EXISTS "CHK_messages_content_format",
        DROP COLUMN IF EXISTS "reply_to_message_id",
        DROP COLUMN IF EXISTS "correlation_id",
        DROP COLUMN IF EXISTS "content_schema_version",
        DROP COLUMN IF EXISTS "content_format"
    `);
  }
}
