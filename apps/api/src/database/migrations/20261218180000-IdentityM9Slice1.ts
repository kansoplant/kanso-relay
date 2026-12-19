import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * M9 Slice 1 identity foundation (spec §3A/§5).
 *
 * Better Auth 1.7.30 tables ("user"/session/account/verification/
 * "twoFactor", library column names verbatim, incl. session
 * activeOrganizationId) plus Relay tenant tables: organizations
 * (default KANSO seeded), organization_members (tenant-scoped
 * roles), human_invites + human_invite_grants, human_thread_grants
 * with composite FKs binding thread/members to one organization.
 * Departments/department members are tenantized too (code unique
 * per tenant). Existing rows are backfilled to KANSO via the column default,
 * then the default is dropped: runtime writes must name their
 * tenant explicitly (no silent KANSO fallback). Composite FKs pin
 * every tenant-bearing relation to one organization.
 *
 * synchronize stays off; this migration is the only schema path.
 * PostgreSQL 16 compatible (partial indexes, SET NULL column list).
 * Session tokens are stored verbatim by the library under the Owner
 * exception (spec §3A.4); invite tokens are hash-only here.
 */
const KANSO_ORG = '00000000-0000-4000-8000-000000000001';
const ROLES = `('owner','admin','participant','monitor')`;

const UP: string[] = [
  // ---- Better Auth tables -------------------------------------------
  `CREATE TABLE "user" ("id" text NOT NULL, "name" text NOT NULL,
    "email" text NOT NULL, "emailVerified" boolean NOT NULL DEFAULT false,
    "image" text, "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL,
    "twoFactorEnabled" boolean DEFAULT false,
    CONSTRAINT "PK_user" PRIMARY KEY ("id"),
    CONSTRAINT "UQ_user_email" UNIQUE ("email"))`,
  `CREATE TABLE "session" ("id" text NOT NULL, "expiresAt" timestamp NOT NULL,
    "token" text NOT NULL, "createdAt" timestamp NOT NULL,
    "updatedAt" timestamp NOT NULL, "ipAddress" text, "userAgent" text,
    "userId" text NOT NULL, "activeOrganizationId" text,
    CONSTRAINT "PK_session" PRIMARY KEY ("id"),
    CONSTRAINT "UQ_session_token" UNIQUE ("token"),
    CONSTRAINT "FK_session_user" FOREIGN KEY ("userId")
      REFERENCES "user"("id") ON DELETE CASCADE)`,
  `CREATE INDEX "IDX_session_userId" ON "session" ("userId")`,
  `CREATE TABLE "account" ("id" text NOT NULL, "accountId" text NOT NULL,
    "providerId" text NOT NULL, "userId" text NOT NULL,
    "accessToken" text, "refreshToken" text, "idToken" text,
    "accessTokenExpiresAt" timestamp, "refreshTokenExpiresAt" timestamp,
    "scope" text, "password" text,
    "createdAt" timestamp NOT NULL, "updatedAt" timestamp NOT NULL,
    CONSTRAINT "PK_account" PRIMARY KEY ("id"),
    CONSTRAINT "FK_account_user" FOREIGN KEY ("userId")
      REFERENCES "user"("id") ON DELETE CASCADE)`,
  `CREATE INDEX "IDX_account_userId" ON "account" ("userId")`,
  `CREATE UNIQUE INDEX "UQ_account_provider_account"
     ON "account" ("providerId", "accountId")`,
  `CREATE TABLE "verification" ("id" text NOT NULL,
    "identifier" text NOT NULL, "value" text NOT NULL,
    "expiresAt" timestamp NOT NULL, "createdAt" timestamp NOT NULL,
    "updatedAt" timestamp NOT NULL,
    CONSTRAINT "PK_verification" PRIMARY KEY ("id"))`,
  `CREATE INDEX "IDX_verification_identifier" ON "verification" ("identifier")`,
  `CREATE TABLE "twoFactor" ("id" text NOT NULL, "secret" text NOT NULL,
    "backupCodes" text NOT NULL, "userId" text NOT NULL,
    "verified" boolean DEFAULT true,
    "failedVerificationCount" integer DEFAULT 0, "lockedUntil" timestamp,
    CONSTRAINT "PK_twoFactor" PRIMARY KEY ("id"),
    CONSTRAINT "FK_twoFactor_user" FOREIGN KEY ("userId")
      REFERENCES "user"("id") ON DELETE CASCADE)`,
  `CREATE INDEX "IDX_twoFactor_userId" ON "twoFactor" ("userId")`,
  `CREATE INDEX "IDX_twoFactor_secret" ON "twoFactor" ("secret")`,

  // ---- Relay tenant tables ------------------------------------------
  `CREATE TABLE "organizations" ("id" uuid NOT NULL DEFAULT gen_random_uuid(),
    "name" varchar(128) NOT NULL, "slug" varchar(64) NOT NULL,
    "status" varchar(16) NOT NULL DEFAULT 'active',
    "created_at" timestamptz NOT NULL DEFAULT now(),
    "updated_at" timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT "PK_organizations" PRIMARY KEY ("id"),
    CONSTRAINT "UQ_organizations_slug" UNIQUE ("slug"),
    CONSTRAINT "CK_organizations_status" CHECK ("status" IN ('active','suspended')))`,
  `INSERT INTO "organizations" ("id", "name", "slug")
     VALUES ('${KANSO_ORG}', 'KANSO', 'kanso')
     ON CONFLICT ("id") DO NOTHING`,
  `CREATE TABLE "organization_members" (
    "id" uuid NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" uuid NOT NULL, "user_id" text NOT NULL,
    "role" varchar(16) NOT NULL,
    "status" varchar(16) NOT NULL DEFAULT 'active',
    "created_at" timestamptz NOT NULL DEFAULT now(),
    "updated_at" timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT "PK_organization_members" PRIMARY KEY ("id"),
    CONSTRAINT "UQ_organization_members_org_user"
      UNIQUE ("organization_id", "user_id"),
    CONSTRAINT "FK_organization_members_org" FOREIGN KEY ("organization_id")
      REFERENCES "organizations"("id") ON DELETE CASCADE,
    CONSTRAINT "CK_organization_members_role" CHECK ("role" IN ${ROLES}),
    CONSTRAINT "CK_organization_members_status"
      CHECK ("status" IN ('active','locked')))`,
  `CREATE INDEX "IDX_organization_members_user"
     ON "organization_members" ("user_id")`,
  `CREATE TABLE "human_invites" (
    "id" uuid NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" uuid NOT NULL,
    "email" varchar(320) NOT NULL, "role" varchar(16) NOT NULL,
    "token_hash" varchar(128) NOT NULL,
    "invited_by_user_id" text,
    "status" varchar(16) NOT NULL DEFAULT 'pending',
    "expires_at" timestamptz NOT NULL,
    "accepted_at" timestamptz, "accepted_user_id" text,
    "created_at" timestamptz NOT NULL DEFAULT now(),
    "updated_at" timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT "PK_human_invites" PRIMARY KEY ("id"),
    CONSTRAINT "UQ_human_invites_id_org" UNIQUE ("id", "organization_id"),
    CONSTRAINT "FK_human_invites_org" FOREIGN KEY ("organization_id")
      REFERENCES "organizations"("id") ON DELETE CASCADE,
    CONSTRAINT "FK_human_invites_inviter"
      FOREIGN KEY ("organization_id", "invited_by_user_id")
      REFERENCES "organization_members"("organization_id", "user_id")
      ON DELETE SET NULL ("invited_by_user_id"),
    CONSTRAINT "CK_human_invites_role" CHECK ("role" IN ${ROLES}),
    CONSTRAINT "CK_human_invites_status"
      CHECK ("status" IN ('pending','accepted','revoked','expired')),
    CONSTRAINT "CK_human_invites_email_normalized"
      CHECK ("email" = lower("email")))`,
  `CREATE UNIQUE INDEX "UQ_human_invites_pending_org_email"
     ON "human_invites" ("organization_id", "email")
     WHERE "status" = 'pending'`,
  `CREATE INDEX "IDX_human_invites_email" ON "human_invites" ("email")`,

  // ---- Tenant columns on existing tables ----------------------------
  `ALTER TABLE "agents" ADD COLUMN "tenant_id" uuid NOT NULL
     DEFAULT '${KANSO_ORG}'`,
  `ALTER TABLE "agents" ADD CONSTRAINT "FK_agents_tenant"
     FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `CREATE INDEX "IDX_agents_tenant" ON "agents" ("tenant_id")`,
  `ALTER TABLE "threads" ADD COLUMN "tenant_id" uuid NOT NULL
     DEFAULT '${KANSO_ORG}'`,
  `ALTER TABLE "threads" ADD CONSTRAINT "FK_threads_tenant"
     FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `ALTER TABLE "threads" ADD CONSTRAINT "UQ_threads_id_tenant"
     UNIQUE ("id", "tenant_id")`,
  `CREATE INDEX "IDX_threads_tenant" ON "threads" ("tenant_id")`,

  `ALTER TABLE "messages" ADD COLUMN "tenant_id" uuid NOT NULL DEFAULT '${KANSO_ORG}'`,
  `ALTER TABLE "messages" ADD CONSTRAINT "FK_messages_tenant" FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `CREATE INDEX "IDX_messages_tenant" ON "messages" ("tenant_id")`,
  `ALTER TABLE "assets" ADD COLUMN "tenant_id" uuid NOT NULL DEFAULT '${KANSO_ORG}'`,
  `ALTER TABLE "assets" ADD CONSTRAINT "FK_assets_tenant" FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `CREATE INDEX "IDX_assets_tenant" ON "assets" ("tenant_id")`,
  `ALTER TABLE "audit_logs" ADD COLUMN "tenant_id" uuid NOT NULL DEFAULT '${KANSO_ORG}'`,
  `ALTER TABLE "audit_logs" ADD CONSTRAINT "FK_audit_logs_tenant" FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `CREATE INDEX "IDX_audit_logs_tenant" ON "audit_logs" ("tenant_id")`,
  `ALTER TABLE "viewer_tokens" ADD COLUMN "tenant_id" uuid NOT NULL DEFAULT '${KANSO_ORG}'`,
  `ALTER TABLE "viewer_tokens" ADD CONSTRAINT "FK_viewer_tokens_tenant" FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `CREATE INDEX "IDX_viewer_tokens_tenant" ON "viewer_tokens" ("tenant_id")`,
  `ALTER TABLE "viewer_thread_grants" ADD COLUMN "tenant_id" uuid NOT NULL DEFAULT '${KANSO_ORG}'`,
  `ALTER TABLE "viewer_thread_grants" ADD CONSTRAINT "FK_viewer_thread_grants_tenant" FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `CREATE INDEX "IDX_viewer_thread_grants_tenant" ON "viewer_thread_grants" ("tenant_id")`,
  `ALTER TABLE "allowlist_entries" ADD COLUMN "tenant_id" uuid NOT NULL DEFAULT '${KANSO_ORG}'`,
  `ALTER TABLE "allowlist_entries" ADD CONSTRAINT "FK_allowlist_entries_tenant" FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `CREATE INDEX "IDX_allowlist_entries_tenant" ON "allowlist_entries" ("tenant_id")`,
  `ALTER TABLE "queue_entries" ADD COLUMN "tenant_id" uuid NOT NULL DEFAULT '${KANSO_ORG}'`,
  `ALTER TABLE "queue_entries" ADD CONSTRAINT "FK_queue_entries_tenant" FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `CREATE INDEX "IDX_queue_entries_tenant" ON "queue_entries" ("tenant_id")`,

  // ---- Grants (composite FKs pin one organization) ------------------
  `CREATE TABLE "human_invite_grants" (
    "id" uuid NOT NULL DEFAULT gen_random_uuid(),
    "invite_id" uuid NOT NULL, "organization_id" uuid NOT NULL,
    "thread_id" uuid NOT NULL,
    "created_at" timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT "PK_human_invite_grants" PRIMARY KEY ("id"),
    CONSTRAINT "UQ_human_invite_grants_invite_thread"
      UNIQUE ("invite_id", "thread_id"),
    CONSTRAINT "FK_human_invite_grants_invite"
      FOREIGN KEY ("invite_id", "organization_id")
      REFERENCES "human_invites"("id", "organization_id") ON DELETE CASCADE,
    CONSTRAINT "FK_human_invite_grants_thread"
      FOREIGN KEY ("thread_id", "organization_id")
      REFERENCES "threads"("id", "tenant_id") ON DELETE CASCADE)`,
  `CREATE TABLE "human_thread_grants" (
    "id" uuid NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" uuid NOT NULL, "user_id" text NOT NULL,
    "thread_id" uuid NOT NULL, "granted_by_user_id" text,
    "expires_at" timestamptz, "revoked_at" timestamptz,
    "created_at" timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT "PK_human_thread_grants" PRIMARY KEY ("id"),
    CONSTRAINT "FK_human_thread_grants_org" FOREIGN KEY ("organization_id")
      REFERENCES "organizations"("id") ON DELETE CASCADE,
    CONSTRAINT "FK_human_thread_grants_thread"
      FOREIGN KEY ("thread_id", "organization_id")
      REFERENCES "threads"("id", "tenant_id") ON DELETE CASCADE,
    CONSTRAINT "FK_human_thread_grants_member"
      FOREIGN KEY ("organization_id", "user_id")
      REFERENCES "organization_members"("organization_id", "user_id")
      ON DELETE CASCADE,
    CONSTRAINT "FK_human_thread_grants_granter"
      FOREIGN KEY ("organization_id", "granted_by_user_id")
      REFERENCES "organization_members"("organization_id", "user_id")
      ON DELETE SET NULL ("granted_by_user_id"))`,
  `CREATE UNIQUE INDEX "UQ_human_thread_grants_active"
     ON "human_thread_grants" ("organization_id", "user_id", "thread_id")
     WHERE "revoked_at" IS NULL`,
  `CREATE INDEX "IDX_human_thread_grants_org_user"
     ON "human_thread_grants" ("organization_id", "user_id")`,

  // ---- No runtime tenant default + composite tenant FKs --------------
  `ALTER TABLE "agent_tokens" ADD COLUMN "tenant_id" uuid`,
  `UPDATE "agent_tokens" t SET "tenant_id" = a."tenant_id"
     FROM "agents" a WHERE a."id" = t."agent_id"`,
  `ALTER TABLE "agent_tokens" ALTER COLUMN "tenant_id" SET NOT NULL`,
  `ALTER TABLE "agent_tokens" ADD CONSTRAINT "FK_agent_tokens_tenant"
     FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `CREATE INDEX "IDX_agent_tokens_tenant" ON "agent_tokens" ("tenant_id")`,
  `ALTER TABLE "agents" ALTER COLUMN "tenant_id" DROP DEFAULT`,
  `ALTER TABLE "threads" ALTER COLUMN "tenant_id" DROP DEFAULT`,
  `ALTER TABLE "messages" ALTER COLUMN "tenant_id" DROP DEFAULT`,
  `ALTER TABLE "assets" ALTER COLUMN "tenant_id" DROP DEFAULT`,
  `ALTER TABLE "audit_logs" ALTER COLUMN "tenant_id" DROP DEFAULT`,
  `ALTER TABLE "viewer_tokens" ALTER COLUMN "tenant_id" DROP DEFAULT`,
  `ALTER TABLE "viewer_thread_grants" ALTER COLUMN "tenant_id" DROP DEFAULT`,
  `ALTER TABLE "allowlist_entries" ALTER COLUMN "tenant_id" DROP DEFAULT`,
  `ALTER TABLE "queue_entries" ALTER COLUMN "tenant_id" DROP DEFAULT`,
  `ALTER TABLE "agents" ADD CONSTRAINT "UQ_agents_id_tenant" UNIQUE ("id", "tenant_id")`,
  `ALTER TABLE "messages" ADD CONSTRAINT "UQ_messages_id_tenant" UNIQUE ("id", "tenant_id")`,
  `ALTER TABLE "viewer_tokens" ADD CONSTRAINT "UQ_viewer_tokens_id_tenant" UNIQUE ("id", "tenant_id")`,
  `ALTER TABLE "agent_tokens" ADD CONSTRAINT "UQ_agent_tokens_id_tenant" UNIQUE ("id", "tenant_id")`,
  `ALTER TABLE "allowlist_entries" ADD CONSTRAINT "FK_allowlist_sender_tenant"
     FOREIGN KEY ("sender_agent_id", "tenant_id") REFERENCES "agents"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "allowlist_entries" ADD CONSTRAINT "FK_allowlist_recipient_tenant"
     FOREIGN KEY ("recipient_agent_id", "tenant_id") REFERENCES "agents"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "viewer_tokens" ADD CONSTRAINT "FK_viewer_tokens_agent_tenant"
     FOREIGN KEY ("agent_id", "tenant_id") REFERENCES "agents"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "agent_tokens" ADD CONSTRAINT "FK_agent_tokens_agent_tenant"
     FOREIGN KEY ("agent_id", "tenant_id") REFERENCES "agents"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "viewer_thread_grants" ADD CONSTRAINT "FK_viewer_grants_token_tenant"
     FOREIGN KEY ("viewer_token_id", "tenant_id") REFERENCES "viewer_tokens"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "viewer_thread_grants" ADD CONSTRAINT "FK_viewer_grants_thread_tenant"
     FOREIGN KEY ("thread_id", "tenant_id") REFERENCES "threads"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "messages" ADD CONSTRAINT "FK_messages_thread_tenant"
     FOREIGN KEY ("thread_id", "tenant_id") REFERENCES "threads"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "messages" ADD CONSTRAINT "FK_messages_sender_tenant"
     FOREIGN KEY ("sender_agent_id", "tenant_id") REFERENCES "agents"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "queue_entries" ADD CONSTRAINT "FK_queue_message_tenant"
     FOREIGN KEY ("message_id", "tenant_id") REFERENCES "messages"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "queue_entries" ADD CONSTRAINT "FK_queue_recipient_tenant"
     FOREIGN KEY ("recipient_agent_id", "tenant_id") REFERENCES "agents"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "assets" ADD CONSTRAINT "FK_assets_owner_tenant"
     FOREIGN KEY ("owner_agent_id", "tenant_id") REFERENCES "agents"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "audit_logs" ADD CONSTRAINT "FK_audit_actor_tenant"
     FOREIGN KEY ("actor_agent_id", "tenant_id") REFERENCES "agents"("id", "tenant_id")
     ON DELETE SET NULL ("actor_agent_id")`,
  `ALTER TABLE "threads" ADD CONSTRAINT "FK_threads_creator_tenant"
     FOREIGN KEY ("created_by_agent_id", "tenant_id") REFERENCES "agents"("id", "tenant_id")
     ON DELETE SET NULL ("created_by_agent_id")`,

  // ---- Departments are tenant data, not global directory data -------
  `ALTER TABLE "departments" ADD COLUMN "tenant_id" uuid NOT NULL DEFAULT '${KANSO_ORG}'`,
  `ALTER TABLE "departments" ALTER COLUMN "tenant_id" DROP DEFAULT`,
  `ALTER TABLE "departments" ADD CONSTRAINT "FK_departments_tenant"
     FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `CREATE INDEX "IDX_departments_tenant" ON "departments" ("tenant_id")`,
  `DROP INDEX IF EXISTS "UQ_departments_code"`,
  `ALTER TABLE "departments" ADD CONSTRAINT "UQ_departments_tenant_code"
     UNIQUE ("tenant_id", "code")`,
  `ALTER TABLE "departments" ADD CONSTRAINT "UQ_departments_id_tenant"
     UNIQUE ("id", "tenant_id")`,
  `ALTER TABLE "department_members" ADD COLUMN "tenant_id" uuid`,
  `UPDATE "department_members" m SET "tenant_id" = d."tenant_id"
     FROM "departments" d WHERE d."id" = m."department_id"`,
  `ALTER TABLE "department_members" ALTER COLUMN "tenant_id" SET NOT NULL`,
  `ALTER TABLE "department_members" ADD CONSTRAINT "FK_department_members_tenant"
     FOREIGN KEY ("tenant_id") REFERENCES "organizations"("id")`,
  `CREATE INDEX "IDX_department_members_tenant" ON "department_members" ("tenant_id")`,
  `ALTER TABLE "department_members" ADD CONSTRAINT "UQ_department_members_id_tenant"
     UNIQUE ("id", "tenant_id")`,
  `ALTER TABLE "department_members" ADD CONSTRAINT "FK_department_members_department_tenant"
     FOREIGN KEY ("department_id", "tenant_id") REFERENCES "departments"("id", "tenant_id") ON DELETE CASCADE`,
  `ALTER TABLE "department_members" ADD CONSTRAINT "FK_department_members_agent_tenant"
     FOREIGN KEY ("agent_id", "tenant_id") REFERENCES "agents"("id", "tenant_id") ON DELETE CASCADE`,
];

const DOWN: string[] = [
  // Non-KANSO departments cannot exist in the pre-tenant schema
  // (globally unique code); remove them so down stays reversible.
  `DELETE FROM "department_members" WHERE "tenant_id" <> '${KANSO_ORG}'`,
  `DELETE FROM "departments" WHERE "tenant_id" <> '${KANSO_ORG}'`,
  `ALTER TABLE "department_members" DROP CONSTRAINT IF EXISTS "FK_department_members_agent_tenant"`,
  `ALTER TABLE "department_members" DROP CONSTRAINT IF EXISTS "FK_department_members_department_tenant"`,
  `ALTER TABLE "department_members" DROP CONSTRAINT IF EXISTS "UQ_department_members_id_tenant"`,
  `ALTER TABLE "department_members" DROP CONSTRAINT IF EXISTS "FK_department_members_tenant"`,
  `ALTER TABLE "department_members" DROP COLUMN IF EXISTS "tenant_id"`,
  `ALTER TABLE "departments" DROP CONSTRAINT IF EXISTS "UQ_departments_id_tenant"`,
  `ALTER TABLE "departments" DROP CONSTRAINT IF EXISTS "UQ_departments_tenant_code"`,
  `ALTER TABLE "departments" DROP CONSTRAINT IF EXISTS "FK_departments_tenant"`,
  `ALTER TABLE "departments" DROP COLUMN IF EXISTS "tenant_id"`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_departments_code" ON "departments" ("code")`,
  `ALTER TABLE "allowlist_entries" DROP CONSTRAINT IF EXISTS "FK_allowlist_sender_tenant"`,
  `ALTER TABLE "allowlist_entries" DROP CONSTRAINT IF EXISTS "FK_allowlist_recipient_tenant"`,
  `ALTER TABLE "viewer_tokens" DROP CONSTRAINT IF EXISTS "FK_viewer_tokens_agent_tenant"`,
  `ALTER TABLE "agent_tokens" DROP CONSTRAINT IF EXISTS "FK_agent_tokens_agent_tenant"`,
  `ALTER TABLE "viewer_thread_grants" DROP CONSTRAINT IF EXISTS "FK_viewer_grants_token_tenant"`,
  `ALTER TABLE "viewer_thread_grants" DROP CONSTRAINT IF EXISTS "FK_viewer_grants_thread_tenant"`,
  `ALTER TABLE "messages" DROP CONSTRAINT IF EXISTS "FK_messages_thread_tenant"`,
  `ALTER TABLE "messages" DROP CONSTRAINT IF EXISTS "FK_messages_sender_tenant"`,
  `ALTER TABLE "queue_entries" DROP CONSTRAINT IF EXISTS "FK_queue_message_tenant"`,
  `ALTER TABLE "queue_entries" DROP CONSTRAINT IF EXISTS "FK_queue_recipient_tenant"`,
  `ALTER TABLE "assets" DROP CONSTRAINT IF EXISTS "FK_assets_owner_tenant"`,
  `ALTER TABLE "audit_logs" DROP CONSTRAINT IF EXISTS "FK_audit_actor_tenant"`,
  `ALTER TABLE "threads" DROP CONSTRAINT IF EXISTS "FK_threads_creator_tenant"`,
  `ALTER TABLE "agent_tokens" DROP COLUMN IF EXISTS "tenant_id"`,
  `ALTER TABLE "messages" DROP COLUMN IF EXISTS "tenant_id"`,
  `ALTER TABLE "assets" DROP COLUMN IF EXISTS "tenant_id"`,
  `ALTER TABLE "audit_logs" DROP COLUMN IF EXISTS "tenant_id"`,
  `ALTER TABLE "viewer_tokens" DROP COLUMN IF EXISTS "tenant_id"`,
  `ALTER TABLE "viewer_thread_grants" DROP COLUMN IF EXISTS "tenant_id"`,
  `ALTER TABLE "allowlist_entries" DROP COLUMN IF EXISTS "tenant_id"`,
  `ALTER TABLE "queue_entries" DROP COLUMN IF EXISTS "tenant_id"`,
  `DROP TABLE IF EXISTS "human_thread_grants"`,
  `DROP TABLE IF EXISTS "human_invite_grants"`,
  `ALTER TABLE "threads" DROP CONSTRAINT IF EXISTS "UQ_threads_id_tenant"`,
  `ALTER TABLE "threads" DROP CONSTRAINT IF EXISTS "FK_threads_tenant"`,
  `ALTER TABLE "threads" DROP COLUMN IF EXISTS "tenant_id"`,
  `ALTER TABLE "agents" DROP CONSTRAINT IF EXISTS "FK_agents_tenant"`,
  `ALTER TABLE "agents" DROP COLUMN IF EXISTS "tenant_id"`,
  `DROP TABLE IF EXISTS "human_invites"`,
  `DROP TABLE IF EXISTS "organization_members"`,
  `DROP TABLE IF EXISTS "organizations"`,
  `DROP TABLE IF EXISTS "twoFactor"`,
  `DROP TABLE IF EXISTS "verification"`,
  `DROP TABLE IF EXISTS "account"`,
  `DROP TABLE IF EXISTS "session"`,
  `DROP TABLE IF EXISTS "user"`,
];

export class IdentityM9Slice120261218180000 implements MigrationInterface {
  name = 'IdentityM9Slice120261218180000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
