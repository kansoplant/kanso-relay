import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import { Message } from './message.entity';

/**
 * Registry xử lý idempotent (processed-events registry, theo PoC 2).
 *
 * Mỗi "sự kiện xử lý" (vd ack một message, wake một batch) được ghi một
 * lần duy nhất. Xử lý lại cùng sự kiện -> tra registry thấy đã có ->
 * bỏ qua hiệu ứng nghiệp vụ lần 2 (vd ack lần 2 trả `missing`, không
 * tính lại, không wake worker lần 2).
 *
 * - `eventId`: id ổn định do server sinh, vd `ack:<message_id>:<agent_id>`,
 *   UNIQUE toàn cục.
 * - `messageId`: message liên quan (NULL nếu sự kiện không gắn message).
 * - `handler`: tên handler/module đã xử lý, vd `queue.ack`, `queue.claim`.
 *   Cặp (`messageId`, `handler`) cũng UNIQUE để cùng một message không bị
 *   một handler xử lý 2 lần dưới 2 event id khác nhau.
 */
@Entity({ name: 'processed_events' })
@Unique(['messageId', 'handler'])
@Index(['processedAt'])
export class ProcessedEvent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** Id sự kiện ổn định, vd `ack:<message_id>:<agent_id>`. UNIQUE. */
  @Column({ name: 'event_id', type: 'varchar', length: 255, unique: true })
  eventId!: string;

  @Column({ name: 'message_id', type: 'uuid', nullable: true })
  messageId!: string | null;

  @ManyToOne(() => Message, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'message_id' })
  message!: Message | null;

  /** Tên handler đã xử lý sự kiện, vd `queue.ack`. */
  @Column({ name: 'handler', type: 'varchar', length: 128 })
  handler!: string;

  @Column({ name: 'processed_at', type: 'timestamptz' })
  processedAt!: Date;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
