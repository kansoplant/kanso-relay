import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { Agent } from './agent.entity';
import { Message } from './message.entity';

/**
 * Trạng thái của một queue entry (mức từng người nhận — một message nhóm
 * có N entry, mỗi thành viên một entry).
 * - `pending`: đang chờ người nhận claim.
 * - `claimed`: đã claim trong một batch, đang trong lease (300 giây).
 *   Hết lease mà chưa ack -> tự requeue về `pending`.
 * - `acked`: người nhận đã ack — xử lý xong, không giao lại.
 * - `dead_letter`: hết số lần retry tối đa (5 lần, theo DESIGN.md M5)
 *   — chuyển sang dead-letter, giữ 14 ngày để admin xem/xử lý.
 */
export enum QueueEntryStatus {
  Pending = 'pending',
  Claimed = 'claimed',
  Acked = 'acked',
  DeadLetter = 'dead_letter',
}

/**
 * Một mục hàng đợi: một message chờ giao cho một người nhận cụ thể.
 *
 * Ngữ nghĩa claim/lease (tái dùng từ PoC 2, đã kiểm chứng):
 * - Hook của người nhận poll rồi claim TOÀN BỘ pending thành 1 batch
 *   (`batchId` chung cho batch đó), lease 300 giây (`leasedUntil`).
 * - `claimedBy` là id của agent đã claim (chính là người nhận).
 * - Hết lease chưa ack -> requeue: `status` về `pending`,
 *   `attemptCount` tăng, `nextRetryAt` đặt theo backoff; quá số lần
 *   tối đa -> `dead_letter`.
 * - Ack là idempotent: ack lần 2 cho entry đã ack trả `missing`
 *   (ghi vào `processed_events`, xem processed-event.entity.ts).
 *
 * Lookup nóng nhất của hệ thống là "pending của agent X" nên index
 * (`recipientAgentId`, `status`, `nextRetryAt`) là bắt buộc.
 */
@Entity({ name: 'queue_entries' })
@Unique(['messageId', 'recipientAgentId'])
@Index(['recipientAgentId', 'status', 'nextRetryAt'])
@Index(['leasedUntil'])
@Index(['batchId'])
@Check(`"attempt_count" >= 0`)
export class QueueEntry {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid', default: '00000000-0000-4000-8000-000000000001' })
  tenantId!: string;

  @Column({ name: 'message_id', type: 'uuid' })
  messageId!: string;

  @ManyToOne(() => Message, (message) => message.queueEntries, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'message_id' })
  message!: Message;

  @Column({ name: 'recipient_agent_id', type: 'uuid' })
  recipientAgentId!: string;

  @ManyToOne(() => Agent, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'recipient_agent_id' })
  recipient!: Agent;

  @Column({ name: 'status', 
    type: 'enum',
    enum: QueueEntryStatus,
    enumName: 'queue_entry_status',
    default: QueueEntryStatus.Pending,
  })
  status!: QueueEntryStatus;

  /** Id của batch claim chứa entry này (UUID do server sinh khi claim). */
  @Column({ name: 'batch_id', type: 'uuid', nullable: true })
  batchId!: string | null;

  /** Agent đã claim entry này (thường = recipient). NULL khi pending. */
  @Column({ name: 'claimed_by', type: 'uuid', nullable: true })
  claimedBy!: string | null;

  /** Thời điểm claim (đầu lease). */
  @Column({ name: 'claimed_at', type: 'timestamptz', nullable: true })
  claimedAt!: Date | null;

  /** Hết thời điểm này mà chưa ack thì entry được requeue. */
  @Column({ name: 'leased_until', type: 'timestamptz', nullable: true })
  leasedUntil!: Date | null;

  /** Số lần đã claim/retry. Vượt tối đa (5) -> dead_letter. */
  @Column({ name: 'attempt_count', type: 'integer', default: 0 })
  attemptCount!: number;

  /**
   * Số lần entry này đã được gia hạn lease trong lần claim hiện tại
   * (M3, ADR-0012). Claim mới reset về 0; vượt `MAX_LEASE_RENEWALS`
   * thì renew bị từ chối để lease không kéo dài vô hạn.
   */
  @Column({ name: 'renewal_count', type: 'integer', default: 0 })
  renewalCount!: number;

  /** Thời điểm sớm nhất được giao lại sau requeue (backoff). */
  @Column({ name: 'next_retry_at', type: 'timestamptz', nullable: true })
  nextRetryAt!: Date | null;

  @Column({ name: 'acked_at', type: 'timestamptz', nullable: true })
  ackedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
