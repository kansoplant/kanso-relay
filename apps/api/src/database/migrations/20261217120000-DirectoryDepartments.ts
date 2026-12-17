import { MigrationInterface, QueryRunner } from 'typeorm';
const DEPARTMENTS:[string,string][]=[
 ['executive-management','Executive Management'],['marketing-creative','Marketing & Creative'],
 ['technology-automation','Technology & Automation'],['finance-accounting','Finance & Accounting'],
 ['sales-customer-service','Sales & Customer Service'],['operations-supply-chain','Operations & Supply Chain'],
 ['research-business-intelligence','Research & Business Intelligence'],['hr-administration','HR & Administration'],
 ['infrastructure-data-management','Infrastructure & Data Management']];
/** M8.5 Directory: simple departments seeded idempotently by Agent Standard code. */
export class DirectoryDepartments20261217120000 implements MigrationInterface {
 name='DirectoryDepartments20261217120000';
 async up(q:QueryRunner):Promise<void>{
  await q.query(`CREATE TYPE "department_structure_state" AS ENUM ('approved','not_approved')`);
  await q.query(`CREATE TYPE "department_activation_state" AS ENUM ('activated','not_activated')`);
  await q.query(`CREATE TYPE "department_membership_state" AS ENUM ('member','former_member','not_member')`);
  await q.query(`CREATE TYPE "department_appointment_state" AS ENUM ('appointed','not_appointed')`);
  await q.query(`CREATE TABLE "departments" ("id" uuid NOT NULL DEFAULT gen_random_uuid(),"code" varchar(80) NOT NULL,"name" varchar(160) NOT NULL,"structure_state" "department_structure_state" NOT NULL DEFAULT 'approved',"activation_state" "department_activation_state" NOT NULL DEFAULT 'not_activated',"created_at" timestamptz NOT NULL DEFAULT now(),"updated_at" timestamptz NOT NULL DEFAULT now(),CONSTRAINT "PK_departments" PRIMARY KEY ("id"))`);
  await q.query(`CREATE UNIQUE INDEX "UQ_departments_code" ON "departments" ("code")`);
  await q.query(`CREATE TABLE "department_members" ("id" uuid NOT NULL DEFAULT gen_random_uuid(),"department_id" uuid NOT NULL,"agent_id" uuid NOT NULL,"membership_state" "department_membership_state" NOT NULL DEFAULT 'member',"appointment_state" "department_appointment_state" NOT NULL DEFAULT 'not_appointed',"created_at" timestamptz NOT NULL DEFAULT now(),"updated_at" timestamptz NOT NULL DEFAULT now(),CONSTRAINT "PK_department_members" PRIMARY KEY ("id"),CONSTRAINT "UQ_department_members_pair" UNIQUE ("department_id","agent_id"),CONSTRAINT "FK_department_members_department" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE CASCADE,CONSTRAINT "FK_department_members_agent" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE)`);
  await q.query(`CREATE INDEX "IDX_department_members_agent" ON "department_members" ("agent_id")`);
  for(const [code,name] of DEPARTMENTS) await q.query(`INSERT INTO "departments" ("code","name") VALUES ($1,$2) ON CONFLICT ("code") DO NOTHING`,[code,name]);
 }
 async down(q:QueryRunner):Promise<void>{
  await q.query(`DROP TABLE "department_members"`); await q.query(`DROP TABLE "departments"`);
  await q.query(`DROP TYPE "department_appointment_state"`); await q.query(`DROP TYPE "department_membership_state"`);
  await q.query(`DROP TYPE "department_activation_state"`); await q.query(`DROP TYPE "department_structure_state"`);
 }
}
