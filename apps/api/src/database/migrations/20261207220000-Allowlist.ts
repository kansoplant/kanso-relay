import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Migration M2 (Worker A) — bảng allowlist (ADR-0009).
 *
 * M1 không có bảng allowlist; bảng này được thêm ở M2 để `PolicyService`
 * thực thi kiểm tra allowlist khi gửi tin (rest.md §2, §5.5).
 *
 * Ngữ nghĩa mặc định (ADR-0009): sender chưa có dòng nào = cho phép mọi
 * agent active; khi đã có dòng thì chỉ recipient trong danh sách mới
 * được phép.
 *
 * Reversible: `down` xóa bảng (và các FK đi kèm).
 */
export class Allowlist20261207220000 implements MigrationInterface {
  name = 'Allowlist20261207220000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "allowlist_entries" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "sender_agent_id" uuid NOT NULL,
      "recipient_agent_id" uuid NOT NULL,
      "created_by_agent_id" uuid,
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT "PK_allowlist_entries" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_allowlist_entries_sender_recipient" UNIQUE ("sender_agent_id", "recipient_agent_id"),
      CONSTRAINT "FK_allowlist_entries_sender" FOREIGN KEY ("sender_agent_id")
        REFERENCES "agents" ("id") ON DELETE CASCADE,
      CONSTRAINT "FK_allowlist_entries_recipient" FOREIGN KEY ("recipient_agent_id")
        REFERENCES "agents" ("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `CREATE INDEX "IDX_allowlist_entries_sender" ON "allowlist_entries" ("sender_agent_id")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_allowlist_entries_recipient" ON "allowlist_entries" ("recipient_agent_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "allowlist_entries"`);
  }
}
