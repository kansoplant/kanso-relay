import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Decision cards (spec M9 §4.8, plan decision-card v0.1).
 *
 * Opaque state only: no question/label/option/decider plaintext
 * column anywhere — content stays in the encrypted canonical
 * request/response messages. Message FKs are RESTRICT so transport
 * TTL, admin purge or any other delete path cannot remove a card
 * artifact while its state row exists; retention deletes state,
 * idempotency and messages together only after the artifact
 * guarantee (creation + 90 days / max(expires, terminal) + 7 days),
 * and the tombstone table has no FK or expiry at all.
 *
 * Rollback refuses once any card exists: dropping the tables would
 * destroy decision evidence and the indefinite tombstones.
 */
const UP: string[] = [
  `CREATE TABLE "decision_cards" (
     "decision_id" uuid NOT NULL,
     "tenant_id" uuid NOT NULL,
     "thread_id" uuid NOT NULL,
     "request_message_id" uuid NOT NULL,
     "response_message_id" uuid,
     "requester_kind" varchar(16) NOT NULL,
     "requester_id" text NOT NULL,
     "status" varchar(16) NOT NULL DEFAULT 'pending',
     "created_at" timestamptz NOT NULL,
     "expires_at" timestamptz NOT NULL,
     "terminal_at" timestamptz,
     "resolved_by_kind" varchar(16),
     "resolved_by_id" text,
     "artifact_guarantee_until" timestamptz NOT NULL,
     CONSTRAINT "PK_decision_cards" PRIMARY KEY ("decision_id"),
     CONSTRAINT "UQ_decision_cards_request_message"
       UNIQUE ("request_message_id"),
     CONSTRAINT "UQ_decision_cards_response_message"
       UNIQUE ("response_message_id"),
     CONSTRAINT "CHK_decision_cards_status" CHECK (
       "status" IN ('pending', 'resolved', 'expired', 'cancelled')),
     CONSTRAINT "CHK_decision_cards_terminal" CHECK (
       ("status" = 'pending' AND "terminal_at" IS NULL
          AND "response_message_id" IS NULL)
       OR ("status" = 'resolved' AND "terminal_at" IS NOT NULL
          AND "response_message_id" IS NOT NULL
          AND "resolved_by_kind" IS NOT NULL
          AND "resolved_by_id" IS NOT NULL)
       OR ("status" IN ('expired', 'cancelled')
          AND "terminal_at" IS NOT NULL
          AND "response_message_id" IS NULL)),
     CONSTRAINT "CHK_decision_cards_requester" CHECK (
       "requester_kind" IN ('human', 'agent')
       AND ("resolved_by_kind" IS NULL
            OR "resolved_by_kind" IN ('human', 'agent'))),
     CONSTRAINT "FK_decision_cards_thread" FOREIGN KEY
       ("thread_id", "tenant_id")
       REFERENCES "threads" ("id", "tenant_id") ON DELETE RESTRICT,
     CONSTRAINT "FK_decision_cards_request_message" FOREIGN KEY
       ("request_message_id", "tenant_id")
       REFERENCES "messages" ("id", "tenant_id") ON DELETE RESTRICT,
     CONSTRAINT "FK_decision_cards_response_message" FOREIGN KEY
       ("response_message_id", "tenant_id")
       REFERENCES "messages" ("id", "tenant_id") ON DELETE RESTRICT
   )`,
  `CREATE INDEX "IDX_decision_cards_thread_status"
     ON "decision_cards" ("thread_id", "status")`,
  `CREATE INDEX "IDX_decision_cards_status_expires"
     ON "decision_cards" ("status", "expires_at")`,
  `CREATE INDEX "IDX_decision_cards_guarantee"
     ON "decision_cards" ("artifact_guarantee_until")`,
  `CREATE TABLE "decision_tombstones" (
     "decision_id" uuid NOT NULL,
     "thread_id" uuid NOT NULL,
     "status" varchar(16) NOT NULL,
     "created_at" timestamptz NOT NULL,
     "expires_at" timestamptz NOT NULL,
     "terminal_at" timestamptz NOT NULL,
     CONSTRAINT "PK_decision_tombstones" PRIMARY KEY ("decision_id"),
     CONSTRAINT "CHK_decision_tombstones_status" CHECK (
       "status" IN ('resolved', 'expired', 'cancelled'))
   )`,
  `CREATE INDEX "IDX_decision_tombstones_thread"
     ON "decision_tombstones" ("thread_id")`,
  `CREATE TABLE "decision_idempotency" (
     "id" uuid NOT NULL DEFAULT gen_random_uuid(),
     "decision_id" uuid NOT NULL,
     "principal_kind" varchar(16) NOT NULL,
     "principal_id" text NOT NULL,
     "idempotency_key_hash" char(64) NOT NULL,
     "action" varchar(16) NOT NULL,
     "option_id_hash" char(64),
     "result_status" varchar(16) NOT NULL,
     "response_message_id" uuid,
     "terminal_at" timestamptz NOT NULL,
     "created_at" timestamptz NOT NULL,
     CONSTRAINT "PK_decision_idempotency" PRIMARY KEY ("id"),
     CONSTRAINT "UQ_decision_idempotency_principal_key" UNIQUE (
       "decision_id", "principal_kind", "principal_id",
       "idempotency_key_hash"),
     CONSTRAINT "CHK_decision_idempotency_principal" CHECK (
       "principal_kind" IN ('human', 'agent')),
     CONSTRAINT "CHK_decision_idempotency_action" CHECK (
       "action" IN ('resolve', 'cancel')),
     CONSTRAINT "CHK_decision_idempotency_result" CHECK (
       "result_status" IN ('resolved', 'cancelled')),
     CONSTRAINT "FK_decision_idempotency_card" FOREIGN KEY
       ("decision_id") REFERENCES "decision_cards" ("decision_id")
       ON DELETE CASCADE
   )`,
  `CREATE INDEX "IDX_decision_idempotency_decision"
     ON "decision_idempotency" ("decision_id")`,
];

const DOWN: string[] = [
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM "decision_cards")
        OR EXISTS (SELECT 1 FROM "decision_tombstones")
        OR EXISTS (SELECT 1 FROM "decision_idempotency")
     THEN
       RAISE EXCEPTION
         'DecisionCards down refused: decision data exists';
     END IF;
   END $$`,
  `DROP TABLE IF EXISTS "decision_idempotency"`,
  `DROP TABLE IF EXISTS "decision_tombstones"`,
  `DROP TABLE IF EXISTS "decision_cards"`,
];

export class DecisionCards20261228150000 implements MigrationInterface {
  name = 'DecisionCards20261228150000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
