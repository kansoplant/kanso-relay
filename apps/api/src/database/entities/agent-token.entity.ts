import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { Agent } from './agent.entity';

/**
 * Phạm vi (scope) của một token.
 * - `messaging`: token của agent — gửi/nhận tin trong các thread mình là
 *   thành viên, claim/ack queue của chính mình.
 * - `admin`: token quản trị (Hanah/Owner) — quản lý agents/tokens, xem
 *   queue depth, audit log, purge/inspect break-glass. Token admin luôn
 *   gắn với một agent (người giữ) để audit ghi rõ actor.
 */
export enum TokenScope {
  Messaging = 'messaging',
  Admin = 'admin',
}

/**
 * Token xác thực của một agent.
 *
 * Quy tắc bảo mật (theo STORAGE.md):
 * - Token plaintext có dạng `kr_` + 32 byte ngẫu nhiên, chỉ hiển thị ĐÚNG
 *   MỘT LẦN lúc cấp (response của endpoint issue/rotate). Sau đó không
 *   bao giờ đọc lại được.
 * - Database CHỈ lưu SHA-256 hash của token (`tokenHash`). Kẻ lấy được DB
 *   không suy ra được token.
 * - `tokenPrefix` lưu vài ký tự đầu (vd `kr_9f2c…`) chỉ để admin nhận diện
 *   token nào đang nói tới khi thu hồi — không đủ để đoán token.
 * - Thu hồi là tức thì: đặt `revokedAt` (soft-revoke, giữ row để audit).
 *   Không có cột `status` riêng: token còn hiệu lực khi
 *   `revokedAt IS NULL AND (expiresAt IS NULL OR expiresAt > now())`.
 * - Xoay token: tạo token mới, đặt `rotatedAt` trên token cũ rồi thu hồi
 *   token cũ (xem docs/api/rest.md — endpoint rotate).
 */
@Entity({ name: 'agent_tokens' })
@Index(['agentId'])
@Index(['expiresAt'])
export class AgentToken {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({ name: 'agent_id', type: 'uuid' })
  agentId!: string;

  @ManyToOne(() => Agent, (agent) => agent.tokens, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'agent_id' })
  agent!: Agent;

  /** SHA-256 hex (64 ký tự) của token plaintext. UNIQUE — không trùng token. */
  @Column({ name: 'token_hash', type: 'char', length: 64, unique: true })
  tokenHash!: string;

  /**
   * Tiền tố nhận diện, vd `kr_9f2c`. Lưu tối đa 12 ký tự, không chứa
   * phần bí mật của token.
   */
  @Column({ name: 'token_prefix', type: 'varchar', length: 12 })
  tokenPrefix!: string;

  @Column({ name: 'scope', 
    type: 'enum',
    enum: TokenScope,
    enumName: 'token_scope',
    default: TokenScope.Messaging,
  })
  scope!: TokenScope;

  /** Thời điểm token bị thu hồi. NULL = chưa thu hồi. */
  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;

  /** Thời điểm token này được xoay sang token mới (nếu có). */
  @Column({ name: 'rotated_at', type: 'timestamptz', nullable: true })
  rotatedAt!: Date | null;

  /** Hạn dùng. NULL = không hết hạn (token admin/agent dài hạn). */
  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt!: Date | null;

  /** Lần cuối token được dùng xác thực thành công (metadata vận hành). */
  @Column({ name: 'last_used_at', type: 'timestamptz', nullable: true })
  lastUsedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
