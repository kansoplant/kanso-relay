import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import { Agent } from './agent.entity';
import { QueueEntry } from './queue-entry.entity';
import { Thread } from './thread.entity';

/**
 * Trạng thái giao nhận của một message (mức message, khác với trạng thái
 * từng queue entry của từng người nhận).
 * - `queued`: đã lưu, đang chờ người nhận claim/ack.
 * - `delivered`: đã được giao tới TẤT CẢ người nhận (mọi queue entry đã
 *   claim — tức worker đã lấy tin; chưa ack thì vẫn là delivered).
 * - `acked`: mọi người nhận đã ack.
 * - `expired`: quá TTL chưa ack (7 ngày) — retention job đánh dấu trước
 *   khi purge vật lý, để không âm thầm xóa (theo hồ sơ phê duyệt).
 * - `dead_letter`: đã rơi vào dead-letter (hết số lần retry ở queue).
 *
 * Lệch so với thiết kế tham khảo: DESIGN.md dùng `queued|acked|purged`;
 * `purged` không còn là trạng thái vì purge là XÓA row vật lý theo TTL
 * (job retention), còn `expired`/`dead_letter` là trạng thái rõ ràng
 * trước khi xóa.
 */
export enum MessageStatus {
  Queued = 'queued',
  Delivered = 'delivered',
  Acked = 'acked',
  Expired = 'expired',
  DeadLetter = 'dead_letter',
}

/**
 * Stored plaintext format inside `contentCiphertext` (M6).
 * Existing rows default to `legacy_text`; canonical typed-message rows
 * store the deterministic v1 envelope JSON. The discriminator is
 * metadata only — parts/extensions remain inside the ciphertext.
 */
export enum MessageContentFormat {
  LegacyText = 'legacy_text',
  CanonicalV1 = 'canonical_v1',
}

/**
 * Một tin nhắn trong một thread.
 *
 * BẢO MẬT — không lưu plaintext:
 * - `contentCiphertext`: nội dung mã hóa AES-256-GCM (bytea). Chỉ relay
 *   (giữ master key) giải mã khi trả tin cho đúng người nhận qua
 *   REST/MCP có Bearer token; dashboard/audit KHÔNG BAO GIỜ chạm tới cột này.
 * - `contentNonce`: nonce ngẫu nhiên riêng cho mỗi tin (12 byte cho GCM).
 * - `encryptionKeyId`: id phiên bản master key đã dùng (vd `v1`), để xoay
 *   khóa 90 ngày mà tin cũ vẫn đọc được tới khi purge theo TTL.
 * - `contentSizeBytes`: kích thước plaintext (metadata vận hành, phục vụ
 *   giới hạn body và hiển thị dashboard) — không phải nội dung.
 *
 * Idempotency: cặp (`senderAgentId`, `idempotencyKey`) là UNIQUE — gửi
 * trùng cùng key chỉ trả về message đã có với `duplicate: true`, không
 * tạo message/queue entry trùng (tiêu chí nghiệm thu A5).
 *
 * Retention (hồ sơ phê duyệt): chưa ack purge sau 7 ngày (`expiresAt` =
 * `createdAt + 7 ngày`); đã ack purge sau 24 giờ (retention job cập nhật
 * `expiresAt = ackedAt + 24 giờ` khi message chuyển sang `acked`).
 */
@Entity({ name: 'messages' })
@Unique(['senderAgentId', 'idempotencyKey'])
@Index(['threadId', 'createdAt'])
@Index(['status'])
@Index(['expiresAt'])
@Index(['correlationId'], { where: '"correlation_id" IS NOT NULL' })
@Index(['replyToMessageId'], {
  where: '"reply_to_message_id" IS NOT NULL',
})
@Check(`"content_size_bytes" >= 0`)
@Check(
  `"content_format" IN ('legacy_text', 'canonical_v1')`,
)
@Check(
  `("content_format" = 'legacy_text' AND "content_schema_version" IS NULL) OR ("content_format" = 'canonical_v1' AND "content_schema_version" = 1)`,
)
export class Message {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({ name: 'thread_id', type: 'uuid' })
  threadId!: string;

  @ManyToOne(() => Thread, (thread) => thread.messages, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'thread_id' })
  thread!: Thread;

  /** Sender principal (ADR-0033): exactly one of agent/human id set. */
  @Column({ name: 'sender_principal_kind', type: 'varchar', length: 16, default: 'agent' })
  senderPrincipalKind!: 'agent' | 'human';

  @Column({ name: 'sender_agent_id', type: 'uuid', nullable: true })
  senderAgentId!: string | null;

  @Column({ name: 'sender_human_user_id', type: 'text', nullable: true })
  senderHumanUserId!: string | null;

  /** Human display-name snapshot at send time. */
  @Column({ name: 'sender_display_name', type: 'varchar', length: 128, nullable: true })
  senderDisplayName!: string | null;

  @ManyToOne(() => Agent, (agent) => agent.sentMessages, {
    onDelete: 'CASCADE', nullable: true,
  })
  @JoinColumn({ name: 'sender_agent_id' })
  sender!: Agent | null;

  /**
   * Khóa idempotency do client tự sinh (UUID), bắt buộc khi gửi.
   * UNIQUE cùng `senderAgentId`.
   */
  @Column({ name: 'idempotency_key', type: 'varchar', length: 255 })
  idempotencyKey!: string;

  /** Nội dung mã hóa AES-256-GCM. Không bao giờ log hay trả cho admin. */
  @Column({ name: 'content_ciphertext', type: 'bytea' })
  contentCiphertext!: Buffer;

  /** Nonce GCM ngẫu nhiên riêng cho mỗi tin (12 byte). */
  @Column({ name: 'content_nonce', type: 'bytea' })
  contentNonce!: Buffer;

  /** Phiên bản master key đã mã hóa tin này, vd `v1`. */
  @Column({ name: 'encryption_key_id', type: 'varchar', length: 32 })
  encryptionKeyId!: string;

  /** Kích thước plaintext (byte) — metadata, không phải nội dung. */
  @Column({ name: 'content_size_bytes', type: 'integer', default: 0 })
  contentSizeBytes!: number;

  /** Format của plaintext sau giải mã; hàng cũ mặc định legacy. */
  @Column({
    name: 'content_format',
    type: 'varchar',
    length: 32,
    default: MessageContentFormat.LegacyText,
  })
  contentFormat!: MessageContentFormat;

  /** Canonical envelope schema version; NULL cho legacy text. */
  @Column({
    name: 'content_schema_version',
    type: 'integer',
    nullable: true,
  })
  contentSchemaVersion!: number | null;

  /** Optional client correlation UUID (metadata, không phải nội dung). */
  @Column({ name: 'correlation_id', type: 'uuid', nullable: true })
  correlationId!: string | null;

  /** Optional replied-to message UUID (metadata, không phải nội dung). */
  @Column({ name: 'reply_to_message_id', type: 'uuid', nullable: true })
  replyToMessageId!: string | null;

  @Column({ name: 'status',
    type: 'enum',
    enum: MessageStatus,
    enumName: 'message_status',
    default: MessageStatus.Queued,
  })
  status!: MessageStatus;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  /** Thời điểm message cuối cùng chuyển sang `acked` (mọi người nhận). */
  @Column({ name: 'acked_at', type: 'timestamptz', nullable: true })
  ackedAt!: Date | null;

  /**
   * Hạn purge. Mặc định `createdAt + 7 ngày`; khi ack xong, retention job
   * đặt lại thành `ackedAt + 24 giờ`; dead-letter: `createdAt + 14 ngày`.
   */
  /**
   * NULL = shared conversation retention (human-participant thread):
   * agent queue TTL/ACK/dead-letter never purges it (ADR-0033).
   */
  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt!: Date | null;

  /**
   * When retention marked this message `expired` (Review V2 6.4).
   * The purge step only deletes `expired` rows marked at least one
   * retention interval ago, so the `expired` state stays visible for
   * a full run. NULL for rows never marked — and for rows marked
   * before the `expired_at` migration, which remain purgeable.
   */
  @Column({ name: 'expired_at', type: 'timestamptz', nullable: true })
  expiredAt!: Date | null;

  // ---- Relations ---------------------------------------------------------

  @OneToMany(() => QueueEntry, (entry) => entry.message)
  queueEntries!: QueueEntry[];
}
