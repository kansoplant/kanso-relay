import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Migration M3 (Worker B) — cột `renewal_count` trên `queue_entries`
 * (ADR-0012, FR-M4 lease renewal).
 *
 * Lease renewal gia hạn `leased_until` thêm 300 s mỗi lần; `renewal_count`
 * đếm số lần một entry đã được renew trong cùng một lần claim để giới
 * hạn tổng thời gian lease (tối đa `MAX_LEASE_RENEWALS` lần, xem
 * `@kanso-relay/shared`). Hết giới hạn thì renew bị từ chối rõ ràng
 * thay vì giữ lease vô hạn — worker crash vẫn được requeue sau cùng.
 *
 * Reversible: `down` xóa cột (và CHECK đi kèm).
 */
export class RenewalCount20261207233000 implements MigrationInterface {
  name = 'RenewalCount20261207233000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "queue_entries" ADD COLUMN "renewal_count" integer NOT NULL DEFAULT 0`,
    );
    await queryRunner.query(
      `ALTER TABLE "queue_entries" ADD CONSTRAINT "CHK_queue_entries_renewal_count" CHECK ("renewal_count" >= 0)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "queue_entries" DROP CONSTRAINT "CHK_queue_entries_renewal_count"`,
    );
    await queryRunner.query(
      `ALTER TABLE "queue_entries" DROP COLUMN "renewal_count"`,
    );
  }
}
