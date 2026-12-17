import { MigrationInterface, QueryRunner } from 'typeorm';
/** M8.5 Slice 7: per-identity profile preferences (no security fields). */
export class ProfilePreferences20261217140000 implements MigrationInterface {
  name = 'ProfilePreferences20261217140000';
  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "profile_preferences" ("id" uuid NOT NULL DEFAULT gen_random_uuid(),"agent_id" uuid NOT NULL,"theme" varchar(16) NOT NULL DEFAULT 'system',"density" varchar(16) NOT NULL DEFAULT 'comfortable',"language" varchar(8) NOT NULL DEFAULT 'vi',"notifications_enabled" boolean NOT NULL DEFAULT true,"created_at" timestamptz NOT NULL DEFAULT now(),"updated_at" timestamptz NOT NULL DEFAULT now(),CONSTRAINT "PK_profile_preferences" PRIMARY KEY ("id"),CONSTRAINT "UQ_profile_preferences_agent" UNIQUE ("agent_id"),CONSTRAINT "FK_profile_preferences_agent" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE,CONSTRAINT "CK_profile_preferences_theme" CHECK ("theme" IN ('system','light','dark')),CONSTRAINT "CK_profile_preferences_density" CHECK ("density" IN ('comfortable','compact')),CONSTRAINT "CK_profile_preferences_language" CHECK ("language" IN ('vi','en')))`);
  }
  async down(q: QueryRunner): Promise<void> { await q.query(`DROP TABLE "profile_preferences"`); }
}
