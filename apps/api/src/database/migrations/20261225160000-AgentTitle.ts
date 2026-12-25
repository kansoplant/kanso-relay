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
 * Down rejoins name and title with " — " before dropping
 * the column. If any pair would exceed `display_name`
 * (128 chars), down fails before changing or dropping
 * anything, so a title is never silently lost on rollback:
 * shorten the offending name/title, then retry. A title
 * with no display name becomes the display name.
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
  // Fail before any mutation: a rejoined pair over 128 chars
  // would not fit display_name, and dropping title would lose it.
  `DO $$ BEGIN
     IF EXISTS (
       SELECT 1 FROM "agents"
        WHERE "display_name" IS NOT NULL
          AND "title" IS NOT NULL
          AND length("display_name") + 3 + length("title") > 128
     ) THEN
       RAISE EXCEPTION
         'cannot revert AgentTitle: display_name + title exceeds '
         '128 characters for at least one agent; shorten '
         'display_name/title before rollback';
     END IF;
   END $$`,
  `UPDATE "agents"
      SET "display_name" = CASE
            WHEN "display_name" IS NULL THEN "title"
            ELSE "display_name" || ' — ' || "title"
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
