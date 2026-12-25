import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Agent job title gets its own column (Owner 2026-12-25).
 *
 * Until now the title lived inside `display_name` as
 * "Name — Title" (PR #90 UI-first) and the UI split it back
 * out. This migration adds `agents.title` and backfills only
 * rows that match that exact stored shape: a non-empty name,
 * whitespace, an em/en dash, whitespace, then a non-empty
 * title (the same separator rule the UI split used, so
 * hyphenated names like "Mary-Jane" never split). The split
 * happens at the first such separator; a title may itself
 * contain further dashes. Rows that do not match — no
 * separator, a dash without surrounding spaces, an empty
 * name or title side, or a NULL display name — are left
 * byte-for-byte untouched with `title` NULL. The backfill
 * only runs where `title IS NULL`, so re-running it can
 * never overwrite a title set through the API.
 *
 * Down rejoins name and title with " — " where the result
 * still fits `display_name` (128 chars) before dropping the
 * column; a name/title pair too long to rejoin keeps the
 * short name and loses the title on rollback — the
 * documented rollback cost. A title with no display name
 * becomes the display name.
 */
const SPLIT =
  "regexp_match(display_name, '^\\s*(.+?)\\s+[—–]\\s+(.+?)\\s*$')";

const UP: string[] = [
  `ALTER TABLE "agents"
     ADD COLUMN "title" character varying(128)`,
  `UPDATE "agents"
      SET "display_name" = btrim((${SPLIT})[1]),
          "title" = btrim((${SPLIT})[2])
    WHERE "title" IS NULL
      AND "display_name" IS NOT NULL
      AND ${SPLIT} IS NOT NULL
      AND btrim((${SPLIT})[1]) <> ''
      AND btrim((${SPLIT})[2]) <> ''
      AND btrim((${SPLIT})[1]) !~ '^[—–]'
      AND btrim((${SPLIT})[2]) !~ '^[—–]'`,
];

const DOWN: string[] = [
  `UPDATE "agents"
      SET "display_name" = CASE
            WHEN "display_name" IS NULL THEN "title"
            WHEN length("display_name") + 3 + length("title") <= 128
              THEN "display_name" || ' — ' || "title"
            ELSE "display_name"
          END
    WHERE "title" IS NOT NULL`,
  `ALTER TABLE "agents" DROP COLUMN "title"`,
];

export class AgentTitle20261225160000 implements MigrationInterface {
  name = 'AgentTitle20261225160000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
