import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Migration — DM pair invariant (CODE-REVIEW-REMEDIATION-2026-12-08,
 * finding 4.3).
 *
 * Problem: `MessagingService.createThread` checked for an existing DM
 * with `findDmThread` OUTSIDE the insert transaction, and no DB
 * constraint stopped two concurrent creates for the same pair from
 * both inserting — duplicate DM threads for one pair. The pair itself
 * lived only in `thread_members`, where no constraint can express
 * "one thread per unordered pair".
 *
 * Fix: store the canonical pair on the thread row itself —
 * `dm_agent_a_id` / `dm_agent_b_id` (the two member ids in uuid
 * order, via `array_agg(agent_id ORDER BY agent_id)` — Postgres has
 * no `MIN`/`MAX` aggregate for uuid), populated only for
 * `kind = 'dm'` — and enforce it with a partial unique index. The
 * service writes the pair in the same transaction as the thread row
 * and treats a 23505 as "the other create won"
 * (see `MessagingService.createThread`).
 *
 * FAIL LOUDLY: if the database already contains duplicate DM pairs
 * (two `dm` threads for the same unordered pair of agents) or a DM
 * thread with != 2 members, this migration THROWS and applies
 * nothing — it must never silently pick a winner or drop a thread.
 * The offending thread ids are listed in the error. Resolve the
 * duplicates by hand (merge the threads, re-point their messages)
 * and re-run. Run the duplicate-detection query against the target
 * database BEFORE deploying this migration:
 *
 *   SELECT p."pair_a" AS agent_a, p."pair_b" AS agent_b,
 *          COUNT(*) AS thread_count,
 *          array_agg(p."thread_id") AS thread_ids
 *   FROM (
 *     SELECT tm."thread_id" AS "thread_id",
 *            (array_agg(tm."agent_id" ORDER BY tm."agent_id"))[1] AS "pair_a",
 *            (array_agg(tm."agent_id" ORDER BY tm."agent_id"))[2] AS "pair_b"
 *     FROM "thread_members" tm
 *     JOIN "threads" t ON t."id" = tm."thread_id"
 *     WHERE t."kind" = 'dm'
 *     GROUP BY tm."thread_id"
 *     HAVING COUNT(*) = 2
 *   ) p
 *   GROUP BY p."pair_a", p."pair_b"
 *   HAVING COUNT(*) > 1;
 *
 * An empty result means the migration is safe to apply.
 *
 * The CHECKs are part of the invariant, not decoration: NULLs never
 * conflict in a unique index, so without them a DM inserted without
 * its pair would silently escape the index, and without the ordering
 * CHECK the same pair stored as (B, A) would be a second index entry.
 *
 * Reversible: `down` drops the index, the CHECKs and the columns.
 */
export class DmPairIndex20261208180000 implements MigrationInterface {
  name = 'DmPairIndex20261208180000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "threads" ADD COLUMN "dm_agent_a_id" uuid`,
    );
    await queryRunner.query(
      `ALTER TABLE "threads" ADD COLUMN "dm_agent_b_id" uuid`,
    );

    // Fail loudly on malformed DM threads: a DM must have exactly
    // 2 members, otherwise no canonical pair exists for it.
    const malformed = (await queryRunner.query(`
      SELECT t."id" AS "thread_id", COUNT(tm."agent_id") AS "member_count"
      FROM "threads" t
      LEFT JOIN "thread_members" tm ON tm."thread_id" = t."id"
      WHERE t."kind" = 'dm'
      GROUP BY t."id"
      HAVING COUNT(tm."agent_id") <> 2
    `)) as { thread_id: string; member_count: string }[];
    if (malformed.length > 0) {
      throw new Error(
        `DmPairIndex: refusing to migrate — ${malformed.length} DM thread(s) ` +
          `do not have exactly 2 members: ` +
          malformed
            .map((m) => `${m.thread_id} (${m.member_count} members)`)
            .join(', '),
      );
    }

    // Backfill the canonical pair from thread_members: for a
    // 2-member thread the pair is the two member ids in uuid order
    // (array_agg ORDER BY agent_id; Postgres has no MIN/MAX for uuid).
    await queryRunner.query(`
      UPDATE "threads" t
      SET "dm_agent_a_id" = p."pair_a",
          "dm_agent_b_id" = p."pair_b"
      FROM (
        SELECT "thread_id",
               (array_agg("agent_id" ORDER BY "agent_id"))[1] AS "pair_a",
               (array_agg("agent_id" ORDER BY "agent_id"))[2] AS "pair_b"
        FROM "thread_members"
        GROUP BY "thread_id"
        HAVING COUNT(*) = 2
      ) p
      WHERE t."id" = p."thread_id" AND t."kind" = 'dm'
    `);

    // Fail loudly on pre-existing duplicate DM pairs: never
    // silently pick a winner — a human must merge them first.
    const duplicates = (await queryRunner.query(`
      SELECT p."pair_a" AS "agent_a", p."pair_b" AS "agent_b",
             COUNT(*) AS "thread_count",
             array_agg(p."thread_id") AS "thread_ids"
      FROM (
        SELECT tm."thread_id" AS "thread_id",
               (array_agg(tm."agent_id" ORDER BY tm."agent_id"))[1] AS "pair_a",
               (array_agg(tm."agent_id" ORDER BY tm."agent_id"))[2] AS "pair_b"
        FROM "thread_members" tm
        JOIN "threads" t ON t."id" = tm."thread_id"
        WHERE t."kind" = 'dm'
        GROUP BY tm."thread_id"
        HAVING COUNT(*) = 2
      ) p
      GROUP BY p."pair_a", p."pair_b"
      HAVING COUNT(*) > 1
    `)) as {
      agent_a: string;
      agent_b: string;
      thread_count: string;
      thread_ids: string[];
    }[];
    if (duplicates.length > 0) {
      throw new Error(
        `DmPairIndex: refusing to migrate — ${duplicates.length} duplicate DM pair(s) ` +
          `already exist; merge them by hand first: ` +
          duplicates
            .map(
              (d) =>
                `pair (${d.agent_a}, ${d.agent_b}) in ${d.thread_count} threads: ${d.thread_ids.join(', ')}`,
            )
            .join('; '),
      );
    }

    // Invariant: a DM always carries its pair, a group never does,
    // the pair is canonically ordered, and the pair is unique per DM.
    await queryRunner.query(
      `ALTER TABLE "threads" ADD CONSTRAINT "CHK_threads_dm_pair_present" ` +
        `CHECK ("kind" <> 'dm' OR ("dm_agent_a_id" IS NOT NULL AND "dm_agent_b_id" IS NOT NULL))`,
    );
    await queryRunner.query(
      `ALTER TABLE "threads" ADD CONSTRAINT "CHK_threads_dm_pair_absent" ` +
        `CHECK ("kind" = 'dm' OR ("dm_agent_a_id" IS NULL AND "dm_agent_b_id" IS NULL))`,
    );
    await queryRunner.query(
      `ALTER TABLE "threads" ADD CONSTRAINT "CHK_threads_dm_pair_ordered" ` +
        `CHECK ("dm_agent_a_id" IS NULL OR "dm_agent_b_id" IS NULL OR "dm_agent_a_id" < "dm_agent_b_id")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_threads_dm_pair" ON "threads" ("dm_agent_a_id", "dm_agent_b_id") WHERE "kind" = 'dm'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_threads_dm_pair"`);
    await queryRunner.query(
      `ALTER TABLE "threads" DROP CONSTRAINT IF EXISTS "CHK_threads_dm_pair_ordered"`,
    );
    await queryRunner.query(
      `ALTER TABLE "threads" DROP CONSTRAINT IF EXISTS "CHK_threads_dm_pair_absent"`,
    );
    await queryRunner.query(
      `ALTER TABLE "threads" DROP CONSTRAINT IF EXISTS "CHK_threads_dm_pair_present"`,
    );
    await queryRunner.query(
      `ALTER TABLE "threads" DROP COLUMN IF EXISTS "dm_agent_b_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "threads" DROP COLUMN IF EXISTS "dm_agent_a_id"`,
    );
  }
}
