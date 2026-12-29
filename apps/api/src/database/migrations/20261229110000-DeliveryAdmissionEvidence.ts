import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * S1 server admission / delivery evidence (Local Node Daemon plan
 * v0.3 §10-11, spec 2026-12-29). Expand-only: five new tables plus
 * one additive unique constraint; no existing column changes meaning
 * and no legacy row is backfilled — deliveries without an attempt
 * project as `unknown_legacy`, and every recipient stays `legacy`
 * (no route-ownership row) until an operator cutover.
 *
 * Mapping: delivery = `queue_entries` row (one message to one
 * canonical recipient); recipient = `agents.id`; lease = claim
 * batch id. FKs are RESTRICT so retention/purge can never silently
 * destroy admission evidence, an in_doubt hold, or a dedupe key;
 * retention skips messages that have attempts until an evidence
 * retention policy is decided. Rollback keeps these tables (replay
 * guard) — `down` refuses once any S1 data exists, exactly like
 * decision cards. Lock profile: new empty tables + one unique
 * constraint on queue_entries(id, tenant_id) (index build on the
 * existing table; brief ACCESS EXCLUSIVE for the constraint add).
 */
const UP: string[] = [
  `ALTER TABLE "queue_entries" ADD CONSTRAINT
     "UQ_queue_entries_id_tenant" UNIQUE ("id", "tenant_id")`,
  `CREATE TABLE "delivery_nodes" (
     "id" uuid NOT NULL DEFAULT gen_random_uuid(),
     "tenant_id" uuid NOT NULL,
     "name" varchar(128) NOT NULL,
     "token_hash" char(64) NOT NULL,
     "token_prefix" varchar(12) NOT NULL,
     "status" varchar(16) NOT NULL DEFAULT 'active',
     "revoked_at" timestamptz,
     "created_at" timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT "PK_delivery_nodes" PRIMARY KEY ("id"),
     CONSTRAINT "UQ_delivery_nodes_token_hash" UNIQUE ("token_hash"),
     CONSTRAINT "UQ_delivery_nodes_id_tenant" UNIQUE ("id", "tenant_id"),
     CONSTRAINT "CHK_delivery_nodes_status"
       CHECK ("status" IN ('active', 'revoked')),
     CONSTRAINT "CHK_delivery_nodes_revoked" CHECK (
       ("status" = 'active' AND "revoked_at" IS NULL)
       OR ("status" = 'revoked' AND "revoked_at" IS NOT NULL))
   )`,
  `CREATE INDEX "IDX_delivery_nodes_tenant_status"
     ON "delivery_nodes" ("tenant_id", "status")`,
  `CREATE TABLE "delivery_registrations" (
     "id" uuid NOT NULL DEFAULT gen_random_uuid(),
     "tenant_id" uuid NOT NULL,
     "node_id" uuid NOT NULL,
     "recipient_agent_id" uuid NOT NULL,
     "provider_kind" varchar(32) NOT NULL,
     "provider_session_ref_hash" char(64) NOT NULL,
     "provider_thread_ref_hash" char(64),
     "account_home_identity_hash" char(64) NOT NULL,
     "session_generation" bigint NOT NULL,
     "status" varchar(16) NOT NULL DEFAULT 'active',
     "revoked_at" timestamptz,
     "created_at" timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT "PK_delivery_registrations" PRIMARY KEY ("id"),
     CONSTRAINT "UQ_delivery_registrations_id_tenant"
       UNIQUE ("id", "tenant_id"),
     CONSTRAINT "UQ_delivery_registrations_generation" UNIQUE
       ("node_id", "recipient_agent_id", "provider_kind",
        "session_generation"),
     CONSTRAINT "CHK_delivery_registrations_status"
       CHECK ("status" IN ('active', 'superseded', 'revoked')),
     CONSTRAINT "CHK_delivery_registrations_generation"
       CHECK ("session_generation" >= 1),
     CONSTRAINT "FK_delivery_registrations_node" FOREIGN KEY
       ("node_id", "tenant_id")
       REFERENCES "delivery_nodes" ("id", "tenant_id")
       ON DELETE RESTRICT,
     CONSTRAINT "FK_delivery_registrations_recipient" FOREIGN KEY
       ("recipient_agent_id", "tenant_id")
       REFERENCES "agents" ("id", "tenant_id") ON DELETE RESTRICT
   )`,
  `CREATE UNIQUE INDEX "UQ_delivery_registrations_one_active"
     ON "delivery_registrations"
       ("node_id", "recipient_agent_id", "provider_kind")
     WHERE "status" = 'active'`,
  `CREATE INDEX "IDX_delivery_registrations_recipient_status"
     ON "delivery_registrations" ("recipient_agent_id", "status")`,
  `CREATE TABLE "delivery_route_ownership" (
     "recipient_agent_id" uuid NOT NULL,
     "tenant_id" uuid NOT NULL,
     "route_mode" varchar(32) NOT NULL DEFAULT 'legacy',
     "route_epoch" bigint NOT NULL,
     "registration_id" uuid,
     "updated_by_agent_id" uuid,
     "updated_at" timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT "PK_delivery_route_ownership"
       PRIMARY KEY ("recipient_agent_id"),
     CONSTRAINT "CHK_delivery_route_mode"
       CHECK ("route_mode" IN ('legacy', 'admission_required')),
     CONSTRAINT "CHK_delivery_route_epoch" CHECK ("route_epoch" >= 1),
     CONSTRAINT "CHK_delivery_route_registration" CHECK (
       "route_mode" = 'legacy' OR "registration_id" IS NOT NULL),
     CONSTRAINT "FK_delivery_route_recipient" FOREIGN KEY
       ("recipient_agent_id", "tenant_id")
       REFERENCES "agents" ("id", "tenant_id") ON DELETE RESTRICT,
     CONSTRAINT "FK_delivery_route_registration" FOREIGN KEY
       ("registration_id", "tenant_id")
       REFERENCES "delivery_registrations" ("id", "tenant_id")
       ON DELETE RESTRICT
   )`,
  `CREATE TABLE "delivery_attempts" (
     "id" uuid NOT NULL DEFAULT gen_random_uuid(),
     "tenant_id" uuid NOT NULL,
     "delivery_id" uuid NOT NULL,
     "message_id" uuid NOT NULL,
     "recipient_agent_id" uuid NOT NULL,
     "attempt_no" integer NOT NULL,
     "capability_version" integer NOT NULL,
     "route_mode" varchar(32) NOT NULL,
     "evidence_state" varchar(32) NOT NULL DEFAULT 'not_admitted',
     "registration_id" uuid NOT NULL,
     "node_id" uuid,
     "session_generation" bigint NOT NULL,
     "route_epoch" bigint NOT NULL,
     "lease_id" uuid NOT NULL,
     "command_id" uuid,
     "payload_digest" char(64) NOT NULL,
     "admission_id" uuid,
     "admitted_at" timestamptz,
     "outcome_code" varchar(64),
     "outcome_at" timestamptz,
     "closed_at" timestamptz,
     "version" integer NOT NULL DEFAULT 0,
     "created_at" timestamptz NOT NULL DEFAULT now(),
     "updated_at" timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT "PK_delivery_attempts" PRIMARY KEY ("id"),
     CONSTRAINT "UQ_delivery_attempts_id_tenant"
       UNIQUE ("id", "tenant_id"),
     CONSTRAINT "UQ_delivery_attempts_delivery_no"
       UNIQUE ("delivery_id", "attempt_no"),
     CONSTRAINT "CHK_delivery_attempts_state" CHECK (
       "evidence_state" IN ('not_admitted', 'admitted',
         'accepted_to_session', 'refused_before_inject',
         'failed_definite', 'in_doubt')),
     CONSTRAINT "CHK_delivery_attempts_route"
       CHECK ("route_mode" IN ('legacy', 'admission_required')),
     CONSTRAINT "CHK_delivery_attempts_numbers" CHECK (
       "attempt_no" >= 1 AND "capability_version" >= 1
       AND "route_epoch" >= 1 AND "session_generation" >= 1),
     CONSTRAINT "CHK_delivery_attempts_binding" CHECK (
       ("evidence_state" = 'not_admitted' AND "admission_id" IS NULL
         AND "admitted_at" IS NULL AND "command_id" IS NULL)
       OR ("evidence_state" <> 'not_admitted'
         AND "admission_id" IS NOT NULL AND "admitted_at" IS NOT NULL
         AND "command_id" IS NOT NULL AND "node_id" IS NOT NULL)),
     CONSTRAINT "FK_delivery_attempts_delivery" FOREIGN KEY
       ("delivery_id", "tenant_id")
       REFERENCES "queue_entries" ("id", "tenant_id")
       ON DELETE RESTRICT,
     CONSTRAINT "FK_delivery_attempts_message" FOREIGN KEY
       ("message_id", "tenant_id")
       REFERENCES "messages" ("id", "tenant_id") ON DELETE RESTRICT,
     CONSTRAINT "FK_delivery_attempts_recipient" FOREIGN KEY
       ("recipient_agent_id", "tenant_id")
       REFERENCES "agents" ("id", "tenant_id") ON DELETE RESTRICT,
     CONSTRAINT "FK_delivery_attempts_registration" FOREIGN KEY
       ("registration_id", "tenant_id")
       REFERENCES "delivery_registrations" ("id", "tenant_id")
       ON DELETE RESTRICT,
     CONSTRAINT "FK_delivery_attempts_node" FOREIGN KEY
       ("node_id", "tenant_id")
       REFERENCES "delivery_nodes" ("id", "tenant_id")
       ON DELETE RESTRICT
   )`,
  // At most one admitted / in_doubt attempt per delivery (S1 §3.4.2)
  // and at most one open attempt — the data-level CAS backstop.
  `CREATE UNIQUE INDEX "UQ_delivery_attempts_one_admitted"
     ON "delivery_attempts" ("delivery_id")
     WHERE "evidence_state" IN ('admitted', 'in_doubt')
       AND "closed_at" IS NULL`,
  `CREATE UNIQUE INDEX "UQ_delivery_attempts_one_open"
     ON "delivery_attempts" ("delivery_id")
     WHERE "closed_at" IS NULL`,
  `CREATE UNIQUE INDEX "UQ_delivery_attempts_command"
     ON "delivery_attempts" ("command_id")
     WHERE "command_id" IS NOT NULL`,
  `CREATE UNIQUE INDEX "UQ_delivery_attempts_admission"
     ON "delivery_attempts" ("admission_id")
     WHERE "admission_id" IS NOT NULL`,
  `CREATE INDEX "IDX_delivery_attempts_delivery_state"
     ON "delivery_attempts" ("delivery_id", "evidence_state")`,
  `CREATE INDEX "IDX_delivery_attempts_holds"
     ON "delivery_attempts" ("admitted_at")
     WHERE "evidence_state" = 'in_doubt'`,
  `CREATE TABLE "delivery_evidence_events" (
     "id" uuid NOT NULL DEFAULT gen_random_uuid(),
     "tenant_id" uuid NOT NULL,
     "delivery_id" uuid NOT NULL,
     "attempt_id" uuid,
     "recipient_agent_id" uuid NOT NULL,
     "evidence_id" varchar(128),
     "event_kind" varchar(48) NOT NULL,
     "from_state" varchar(32),
     "to_state" varchar(32),
     "actor_kind" varchar(16) NOT NULL,
     "actor_id" uuid,
     "node_id" uuid,
     "registration_id" uuid,
     "session_generation" bigint,
     "route_epoch" bigint,
     "command_id" uuid,
     "admission_id" uuid,
     "payload_digest" char(64),
     "evidence_payload_hash" char(64),
     "provider_kind" varchar(32),
     "provider_session_ref_hash" char(64),
     "provider_thread_ref_hash" char(64),
     "account_home_identity_hash" char(64),
     "detail_code" varchar(64),
     "observed_at" timestamptz,
     "server_received_at" timestamptz NOT NULL DEFAULT now(),
     "created_at" timestamptz NOT NULL DEFAULT now(),
     CONSTRAINT "PK_delivery_evidence_events" PRIMARY KEY ("id"),
     CONSTRAINT "CHK_delivery_evidence_actor"
       CHECK ("actor_kind" IN ('node', 'operator', 'system')),
     CONSTRAINT "FK_delivery_evidence_delivery" FOREIGN KEY
       ("delivery_id", "tenant_id")
       REFERENCES "queue_entries" ("id", "tenant_id")
       ON DELETE RESTRICT,
     CONSTRAINT "FK_delivery_evidence_attempt" FOREIGN KEY
       ("attempt_id", "tenant_id")
       REFERENCES "delivery_attempts" ("id", "tenant_id")
       ON DELETE RESTRICT,
     CONSTRAINT "FK_delivery_evidence_recipient" FOREIGN KEY
       ("recipient_agent_id", "tenant_id")
       REFERENCES "agents" ("id", "tenant_id") ON DELETE RESTRICT
   )`,
  `CREATE UNIQUE INDEX "UQ_delivery_evidence_attempt_evidence"
     ON "delivery_evidence_events" ("attempt_id", "evidence_id")
     WHERE "evidence_id" IS NOT NULL`,
  `CREATE INDEX "IDX_delivery_evidence_delivery_created"
     ON "delivery_evidence_events" ("delivery_id", "created_at")`,
];

const DOWN: string[] = [
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM "delivery_attempts")
        OR EXISTS (SELECT 1 FROM "delivery_evidence_events")
        OR EXISTS (SELECT 1 FROM "delivery_route_ownership")
        OR EXISTS (SELECT 1 FROM "delivery_registrations")
        OR EXISTS (SELECT 1 FROM "delivery_nodes")
     THEN
       RAISE EXCEPTION
         'DeliveryAdmissionEvidence down refused: S1 data exists; '
         'keep the tables as the replay guard (spec S1 §11)';
     END IF;
   END $$`,
  `DROP TABLE IF EXISTS "delivery_evidence_events"`,
  `DROP TABLE IF EXISTS "delivery_attempts"`,
  `DROP TABLE IF EXISTS "delivery_route_ownership"`,
  `DROP TABLE IF EXISTS "delivery_registrations"`,
  `DROP TABLE IF EXISTS "delivery_nodes"`,
  `ALTER TABLE "queue_entries"
     DROP CONSTRAINT IF EXISTS "UQ_queue_entries_id_tenant"`,
];

export class DeliveryAdmissionEvidence20261229110000
  implements MigrationInterface
{
  name = 'DeliveryAdmissionEvidence20261229110000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of UP) await queryRunner.query(sql);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const sql of DOWN) await queryRunner.query(sql);
  }
}
