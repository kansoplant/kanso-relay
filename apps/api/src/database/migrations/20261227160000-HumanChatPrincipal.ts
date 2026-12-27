import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Human chat principal model (ADR-0033, plan human-chat v0.1 Lát 0).
 *
 * Expand-only: principal columns sit beside the legacy agent columns,
 * NOT NULL is relaxed only where a human principal replaces the agent,
 * and CHECKs pin kind <-> legacy column consistency. The pre-existing
 * agent writer keeps working on the new schema (kind defaults to
 * 'agent'; legacy DM rows may leave the principal DM keys NULL).
 *
 * Retention: `messages.expires_at` becomes nullable. NULL means the
 * shared conversation retention policy (Owner decision still pending)
 * owns deletion — agent queue TTL/ACK/dead-letter must never purge a
 * human-participant message or its assets.
 *
 * Rollback: `down` refuses once any human-principal row exists (that
 * is the point of no return); on agent-only data it fully reverses.
 */
const UP: string[] = [
  // ---- threads: creator principal + DM principal pair ---------------
  `ALTER TABLE "threads" ADD COLUMN "created_by_principal_kind" varchar(16)`,
  `ALTER TABLE "threads" ADD COLUMN "created_by_human_user_id" text`,
  `UPDATE "threads" SET "created_by_principal_kind" = 'agent'
     WHERE "created_by_agent_id" IS NOT NULL`,
  `ALTER TABLE "threads" ADD COLUMN "dm_principal_a_key" text`,
  `ALTER TABLE "threads" ADD COLUMN "dm_principal_b_key" text`,
  `UPDATE "threads" SET
     "dm_principal_a_key" = 'agent:' || "dm_agent_a_id"::text,
     "dm_principal_b_key" = 'agent:' || "dm_agent_b_id"::text
     WHERE "kind" = 'dm' AND "dm_agent_a_id" IS NOT NULL`,
  `ALTER TABLE "threads" DROP CONSTRAINT "CHK_threads_dm_pair_present"`,
  `ALTER TABLE "threads" ADD CONSTRAINT "CHK_threads_creator_principal" CHECK (
     ("created_by_principal_kind" IS NULL
        AND "created_by_agent_id" IS NULL
        AND "created_by_human_user_id" IS NULL)
     OR ("created_by_principal_kind" = 'agent'
        AND "created_by_agent_id" IS NOT NULL
        AND "created_by_human_user_id" IS NULL)
     OR ("created_by_principal_kind" = 'human'
        AND "created_by_agent_id" IS NULL
        AND "created_by_human_user_id" IS NOT NULL))`,
  `ALTER TABLE "threads" ADD CONSTRAINT "FK_threads_creator_human_tenant"
     FOREIGN KEY ("tenant_id", "created_by_human_user_id")
     REFERENCES "organization_members" ("organization_id", "user_id")
     ON DELETE RESTRICT`,
  // A DM carries either the legacy agent pair, the principal pair, or
  // both (agent-agent DM written by new code); a group carries neither.
  `ALTER TABLE "threads" ADD CONSTRAINT "CHK_threads_dm_pair_present" CHECK (
     "kind" <> 'dm'
     OR ("dm_agent_a_id" IS NOT NULL AND "dm_agent_b_id" IS NOT NULL)
     OR ("dm_principal_a_key" IS NOT NULL
         AND "dm_principal_b_key" IS NOT NULL))`,
  `ALTER TABLE "threads" ADD CONSTRAINT "CHK_threads_dm_principal_shape" CHECK (
     ("kind" = 'dm'
        AND (("dm_principal_a_key" IS NULL AND "dm_principal_b_key" IS NULL)
             OR ("dm_principal_a_key" IS NOT NULL
                 AND "dm_principal_b_key" IS NOT NULL
                 AND "dm_principal_a_key" < "dm_principal_b_key")))
     OR ("kind" <> 'dm'
        AND "dm_principal_a_key" IS NULL
        AND "dm_principal_b_key" IS NULL))`,
  `CREATE UNIQUE INDEX "UQ_threads_dm_principal_pair"
     ON "threads" ("tenant_id", "dm_principal_a_key", "dm_principal_b_key")
     WHERE "kind" = 'dm' AND "dm_principal_a_key" IS NOT NULL`,

  // ---- thread_members ------------------------------------------------
  `ALTER TABLE "thread_members" ADD COLUMN "principal_kind" varchar(16)
     NOT NULL DEFAULT 'agent'`,
  `ALTER TABLE "thread_members" ADD COLUMN "human_user_id" text`,
  `ALTER TABLE "thread_members" ADD COLUMN "human_display_name" varchar(128)`,
  // Tenant pin for human members (nullable: the legacy agent writer
  // does not set it; new writers always do, and the composite FKs
  // below bind thread + human to that one organization).
  `ALTER TABLE "thread_members" ADD COLUMN "tenant_id" uuid`,
  `UPDATE "thread_members" tm SET "tenant_id" = t."tenant_id"
     FROM "threads" t WHERE t."id" = tm."thread_id"`,
  `ALTER TABLE "thread_members" ADD CONSTRAINT "FK_thread_members_thread_tenant"
     FOREIGN KEY ("thread_id", "tenant_id")
     REFERENCES "threads" ("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "thread_members" ADD CONSTRAINT "FK_thread_members_human_tenant"
     FOREIGN KEY ("tenant_id", "human_user_id")
     REFERENCES "organization_members" ("organization_id", "user_id")
     ON DELETE RESTRICT`,
  `ALTER TABLE "thread_members" ALTER COLUMN "agent_id" DROP NOT NULL`,
  `ALTER TABLE "thread_members" ADD CONSTRAINT "CHK_thread_members_principal" CHECK (
     ("principal_kind" = 'agent' AND "agent_id" IS NOT NULL
        AND "human_user_id" IS NULL)
     OR ("principal_kind" = 'human' AND "agent_id" IS NULL
        AND "human_user_id" IS NOT NULL))`,
  `CREATE UNIQUE INDEX "UQ_thread_members_thread_human"
     ON "thread_members" ("thread_id", "human_user_id")
     WHERE "principal_kind" = 'human'`,
  `CREATE INDEX "IDX_thread_members_human_user"
     ON "thread_members" ("human_user_id")
     WHERE "principal_kind" = 'human'`,

  // ---- messages --------------------------------------------------------
  `ALTER TABLE "messages" ADD COLUMN "sender_principal_kind" varchar(16)
     NOT NULL DEFAULT 'agent'`,
  `ALTER TABLE "messages" ADD COLUMN "sender_human_user_id" text`,
  `ALTER TABLE "messages" ADD COLUMN "sender_display_name" varchar(128)`,
  `ALTER TABLE "messages" ALTER COLUMN "sender_agent_id" DROP NOT NULL`,
  `ALTER TABLE "messages" ALTER COLUMN "expires_at" DROP NOT NULL`,
  `ALTER TABLE "messages" ADD CONSTRAINT "CHK_messages_sender_principal" CHECK (
     ("sender_principal_kind" = 'agent' AND "sender_agent_id" IS NOT NULL
        AND "sender_human_user_id" IS NULL)
     OR ("sender_principal_kind" = 'human' AND "sender_agent_id" IS NULL
        AND "sender_human_user_id" IS NOT NULL))`,
  `ALTER TABLE "messages" ADD CONSTRAINT "FK_messages_sender_human_tenant"
     FOREIGN KEY ("tenant_id", "sender_human_user_id")
     REFERENCES "organization_members" ("organization_id", "user_id")
     ON DELETE RESTRICT`,
  `CREATE UNIQUE INDEX "UQ_messages_human_idempotency"
     ON "messages" ("tenant_id", "sender_human_user_id", "idempotency_key")
     WHERE "sender_principal_kind" = 'human'`,

  // ---- assets ----------------------------------------------------------
  `ALTER TABLE "assets" ADD COLUMN "owner_principal_kind" varchar(16)
     NOT NULL DEFAULT 'agent'`,
  `ALTER TABLE "assets" ADD COLUMN "owner_human_user_id" text`,
  `ALTER TABLE "assets" ADD COLUMN "owner_display_name" varchar(128)`,
  `ALTER TABLE "assets" ALTER COLUMN "owner_agent_id" DROP NOT NULL`,
  `ALTER TABLE "assets" ADD CONSTRAINT "CHK_assets_owner_principal" CHECK (
     ("owner_principal_kind" = 'agent' AND "owner_agent_id" IS NOT NULL
        AND "owner_human_user_id" IS NULL)
     OR ("owner_principal_kind" = 'human' AND "owner_agent_id" IS NULL
        AND "owner_human_user_id" IS NOT NULL))`,
  `ALTER TABLE "assets" ADD CONSTRAINT "FK_assets_owner_human_tenant"
     FOREIGN KEY ("tenant_id", "owner_human_user_id")
     REFERENCES "organization_members" ("organization_id", "user_id")
     ON DELETE RESTRICT`,
  `CREATE INDEX "IDX_assets_human_owner_status"
     ON "assets" ("owner_human_user_id", "status")
     WHERE "owner_principal_kind" = 'human'`,
];

const DOWN: string[] = [
  // Point of no return: never silently delete human conversation data.
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM "thread_members" WHERE "principal_kind" = 'human')
        OR EXISTS (SELECT 1 FROM "messages" WHERE "sender_principal_kind" = 'human')
        OR EXISTS (SELECT 1 FROM "assets" WHERE "owner_principal_kind" = 'human')
        OR EXISTS (SELECT 1 FROM "threads" WHERE "created_by_principal_kind" = 'human')
        OR EXISTS (SELECT 1 FROM "messages" WHERE "expires_at" IS NULL)
     THEN
       RAISE EXCEPTION 'HumanChatPrincipal down refused: human-principal data exists';
     END IF;
   END $$`,
  `DROP INDEX IF EXISTS "IDX_assets_human_owner_status"`,
  `ALTER TABLE "assets" DROP CONSTRAINT IF EXISTS "FK_assets_owner_human_tenant"`,
  `ALTER TABLE "assets" DROP CONSTRAINT IF EXISTS "CHK_assets_owner_principal"`,
  `ALTER TABLE "assets" ALTER COLUMN "owner_agent_id" SET NOT NULL`,
  `ALTER TABLE "assets" DROP COLUMN IF EXISTS "owner_display_name"`,
  `ALTER TABLE "assets" DROP COLUMN IF EXISTS "owner_human_user_id"`,
  `ALTER TABLE "assets" DROP COLUMN IF EXISTS "owner_principal_kind"`,
  `DROP INDEX IF EXISTS "UQ_messages_human_idempotency"`,
  `ALTER TABLE "messages" DROP CONSTRAINT IF EXISTS "FK_messages_sender_human_tenant"`,
  `ALTER TABLE "messages" DROP CONSTRAINT IF EXISTS "CHK_messages_sender_principal"`,
  `ALTER TABLE "messages" ALTER COLUMN "expires_at" SET NOT NULL`,
  `ALTER TABLE "messages" ALTER COLUMN "sender_agent_id" SET NOT NULL`,
  `ALTER TABLE "messages" DROP COLUMN IF EXISTS "sender_display_name"`,
  `ALTER TABLE "messages" DROP COLUMN IF EXISTS "sender_human_user_id"`,
  `ALTER TABLE "messages" DROP COLUMN IF EXISTS "sender_principal_kind"`,
  `DROP INDEX IF EXISTS "IDX_thread_members_human_user"`,
  `DROP INDEX IF EXISTS "UQ_thread_members_thread_human"`,
  `ALTER TABLE "thread_members" DROP CONSTRAINT IF EXISTS "CHK_thread_members_principal"`,
  `ALTER TABLE "thread_members" DROP CONSTRAINT IF EXISTS "FK_thread_members_human_tenant"`,
  `ALTER TABLE "thread_members" DROP CONSTRAINT IF EXISTS "FK_thread_members_thread_tenant"`,
  `ALTER TABLE "thread_members" ALTER COLUMN "agent_id" SET NOT NULL`,
  `ALTER TABLE "thread_members" DROP COLUMN IF EXISTS "tenant_id"`,
  `ALTER TABLE "thread_members" DROP COLUMN IF EXISTS "human_display_name"`,
  `ALTER TABLE "thread_members" DROP COLUMN IF EXISTS "human_user_id"`,
  `ALTER TABLE "thread_members" DROP COLUMN IF EXISTS "principal_kind"`,
  `DROP INDEX IF EXISTS "UQ_threads_dm_principal_pair"`,
  `ALTER TABLE "threads" DROP CONSTRAINT IF EXISTS "CHK_threads_dm_principal_shape"`,
  `ALTER TABLE "threads" DROP CONSTRAINT IF EXISTS "CHK_threads_dm_pair_present"`,
  `ALTER TABLE "threads" ADD CONSTRAINT "CHK_threads_dm_pair_present"
     CHECK ("kind" <> 'dm' OR ("dm_agent_a_id" IS NOT NULL AND "dm_agent_b_id" IS NOT NULL))`,
  `ALTER TABLE "threads" DROP CONSTRAINT IF EXISTS "FK_threads_creator_human_tenant"`,
  `ALTER TABLE "threads" DROP CONSTRAINT IF EXISTS "CHK_threads_creator_principal"`,
  `ALTER TABLE "threads" DROP COLUMN IF EXISTS "dm_principal_b_key"`,
  `ALTER TABLE "threads" DROP COLUMN IF EXISTS "dm_principal_a_key"`,
  `ALTER TABLE "threads" DROP COLUMN IF EXISTS "created_by_human_user_id"`,
  `ALTER TABLE "threads" DROP COLUMN IF EXISTS "created_by_principal_kind"`,
];

export class HumanChatPrincipal20261227160000
  implements MigrationInterface
{
  name = 'HumanChatPrincipal20261227160000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
