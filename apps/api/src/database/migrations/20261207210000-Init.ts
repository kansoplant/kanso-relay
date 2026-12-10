import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Migration khởi tạo M1 — toàn bộ schema KANSO Relay.
 *
 * Khớp 1-1 với các entity trong `src/database/entities/` (tên bảng, tên
 * cột snake_case, enum, unique, index, check, FK). Chạy bằng TypeORM 0.3
 * (`typeorm migration:run`, `migration:revert`). Không bật
 * `synchronize` ở bất kỳ môi trường nào — schema chỉ thay đổi qua migration.
 *
 * Thứ tự tạo: enum types -> agents -> agent_tokens -> threads ->
 * thread_members -> messages -> queue_entries -> processed_events ->
 * audit_logs. Down làm ngược lại.
 */
export class Init20261207210000 implements MigrationInterface {
  name = 'Init20261207210000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // UUID mặc định gen_random_uuid() (PostgreSQL 16, pgcrypto có sẵn).
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS "pgcrypto"`);

    // ---- Enum types ------------------------------------------------------
    await queryRunner.query(
      `CREATE TYPE "agent_status" AS ENUM ('active', 'suspended')`,
    );
    await queryRunner.query(
      `CREATE TYPE "token_scope" AS ENUM ('messaging', 'admin')`,
    );
    await queryRunner.query(
      `CREATE TYPE "thread_kind" AS ENUM ('dm', 'group')`,
    );
    await queryRunner.query(
      `CREATE TYPE "message_status" AS ENUM ('queued', 'delivered', 'acked', 'expired', 'dead_letter')`,
    );
    await queryRunner.query(
      `CREATE TYPE "queue_entry_status" AS ENUM ('pending', 'claimed', 'acked', 'dead_letter')`,
    );

    // ---- agents ----------------------------------------------------------
    await queryRunner.query(`CREATE TABLE "agents" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "handle" character varying(64) NOT NULL,
      "display_name" character varying(128),
      "status" "agent_status" NOT NULL DEFAULT 'active',
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT "PK_agents" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_agents_handle" UNIQUE ("handle")
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_agents_status" ON "agents" ("status")`,
    );

    // ---- agent_tokens ----------------------------------------------------
    await queryRunner.query(`CREATE TABLE "agent_tokens" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "agent_id" uuid NOT NULL,
      "token_hash" character(64) NOT NULL,
      "token_prefix" character varying(12) NOT NULL,
      "scope" "token_scope" NOT NULL DEFAULT 'messaging',
      "revoked_at" TIMESTAMPTZ,
      "rotated_at" TIMESTAMPTZ,
      "expires_at" TIMESTAMPTZ,
      "last_used_at" TIMESTAMPTZ,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT "PK_agent_tokens" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_agent_tokens_token_hash" UNIQUE ("token_hash"),
      CONSTRAINT "FK_agent_tokens_agent" FOREIGN KEY ("agent_id")
        REFERENCES "agents" ("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_agent_tokens_agent_id" ON "agent_tokens" ("agent_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_agent_tokens_expires_at" ON "agent_tokens" ("expires_at")`,
    );

    // ---- threads ---------------------------------------------------------
    await queryRunner.query(`CREATE TABLE "threads" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "kind" "thread_kind" NOT NULL DEFAULT 'dm',
      "created_by_agent_id" uuid,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT "PK_threads" PRIMARY KEY ("id"),
      CONSTRAINT "FK_threads_created_by" FOREIGN KEY ("created_by_agent_id")
        REFERENCES "agents" ("id") ON DELETE SET NULL
    )`);

    // ---- thread_members --------------------------------------------------
    await queryRunner.query(`CREATE TABLE "thread_members" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "thread_id" uuid NOT NULL,
      "agent_id" uuid NOT NULL,
      "joined_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT "PK_thread_members" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_thread_members_thread_agent" UNIQUE ("thread_id", "agent_id"),
      CONSTRAINT "FK_thread_members_thread" FOREIGN KEY ("thread_id")
        REFERENCES "threads" ("id") ON DELETE CASCADE,
      CONSTRAINT "FK_thread_members_agent" FOREIGN KEY ("agent_id")
        REFERENCES "agents" ("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_thread_members_agent_id" ON "thread_members" ("agent_id")`,
    );

    // ---- messages --------------------------------------------------------
    await queryRunner.query(`CREATE TABLE "messages" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "thread_id" uuid NOT NULL,
      "sender_agent_id" uuid NOT NULL,
      "idempotency_key" character varying(255) NOT NULL,
      "content_ciphertext" bytea NOT NULL,
      "content_nonce" bytea NOT NULL,
      "encryption_key_id" character varying(32) NOT NULL,
      "content_size_bytes" integer NOT NULL DEFAULT 0,
      "status" "message_status" NOT NULL DEFAULT 'queued',
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "acked_at" TIMESTAMPTZ,
      "expires_at" TIMESTAMPTZ NOT NULL,
      CONSTRAINT "PK_messages" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_messages_sender_idempotency" UNIQUE ("sender_agent_id", "idempotency_key"),
      CONSTRAINT "CHK_messages_content_size" CHECK ("content_size_bytes" >= 0),
      CONSTRAINT "FK_messages_thread" FOREIGN KEY ("thread_id")
        REFERENCES "threads" ("id") ON DELETE CASCADE,
      CONSTRAINT "FK_messages_sender" FOREIGN KEY ("sender_agent_id")
        REFERENCES "agents" ("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_messages_thread_created" ON "messages" ("thread_id", "created_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_messages_status" ON "messages" ("status")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_messages_expires_at" ON "messages" ("expires_at")`,
    );

    // ---- queue_entries ---------------------------------------------------
    await queryRunner.query(`CREATE TABLE "queue_entries" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "message_id" uuid NOT NULL,
      "recipient_agent_id" uuid NOT NULL,
      "status" "queue_entry_status" NOT NULL DEFAULT 'pending',
      "batch_id" uuid,
      "claimed_by" uuid,
      "claimed_at" TIMESTAMPTZ,
      "leased_until" TIMESTAMPTZ,
      "attempt_count" integer NOT NULL DEFAULT 0,
      "next_retry_at" TIMESTAMPTZ,
      "acked_at" TIMESTAMPTZ,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT "PK_queue_entries" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_queue_entries_message_recipient" UNIQUE ("message_id", "recipient_agent_id"),
      CONSTRAINT "CHK_queue_entries_attempts" CHECK ("attempt_count" >= 0),
      CONSTRAINT "FK_queue_entries_message" FOREIGN KEY ("message_id")
        REFERENCES "messages" ("id") ON DELETE CASCADE,
      CONSTRAINT "FK_queue_entries_recipient" FOREIGN KEY ("recipient_agent_id")
        REFERENCES "agents" ("id") ON DELETE CASCADE
    )`);
    // Lookup nóng nhất: pending của một agent (poll/claim của hook).
    await queryRunner.query(
      `CREATE INDEX "IDX_queue_recipient_status_retry" ON "queue_entries" ("recipient_agent_id", "status", "next_retry_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_queue_leased_until" ON "queue_entries" ("leased_until")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_queue_batch_id" ON "queue_entries" ("batch_id")`,
    );

    // ---- processed_events ------------------------------------------------
    await queryRunner.query(`CREATE TABLE "processed_events" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "event_id" character varying(255) NOT NULL,
      "message_id" uuid,
      "handler" character varying(128) NOT NULL,
      "processed_at" TIMESTAMPTZ NOT NULL,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT "PK_processed_events" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_processed_events_event_id" UNIQUE ("event_id"),
      CONSTRAINT "UQ_processed_events_message_handler" UNIQUE ("message_id", "handler"),
      CONSTRAINT "FK_processed_events_message" FOREIGN KEY ("message_id")
        REFERENCES "messages" ("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_processed_events_processed_at" ON "processed_events" ("processed_at")`,
    );

    // ---- audit_logs ------------------------------------------------------
    await queryRunner.query(`CREATE TABLE "audit_logs" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "actor" character varying(64) NOT NULL,
      "actor_agent_id" uuid,
      "action" character varying(128) NOT NULL,
      "target_type" character varying(64),
      "target_id" character varying(255),
      "metadata" jsonb,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT "PK_audit_logs" PRIMARY KEY ("id"),
      CONSTRAINT "FK_audit_logs_actor_agent" FOREIGN KEY ("actor_agent_id")
        REFERENCES "agents" ("id") ON DELETE SET NULL
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_audit_actor_created" ON "audit_logs" ("actor", "created_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_audit_action_created" ON "audit_logs" ("action", "created_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_audit_target" ON "audit_logs" ("target_type", "target_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "audit_logs"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "processed_events"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "queue_entries"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "messages"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "thread_members"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "threads"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "agent_tokens"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "agents"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "queue_entry_status"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "message_status"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "thread_kind"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "token_scope"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "agent_status"`);
  }
}
