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
 * Nhật ký kiểm tra (audit log) — CHỈ METADATA, không bao giờ chứa nội
 * dung tin nhắn, token hay secret.
 *
 * Ghi lại mọi hành động quản trị và vận hành quan trọng: cấp/xoay/thu hồi
 * token, tạo/xóa agent, thêm/bớt thành viên thread, purge/inspect
 * break-glass, dead-letter, đăng nhập admin thất bại, v.v.
 *
 * - `actor`: định danh người thực hiện — handle của agent (vd `muse-hanah`),
 *   `admin` cho token admin, hoặc `system` cho job nội bộ (retention...).
 * - `action`: động từ dạng snake_case, vd `token.issue`, `message.purge`.
 *   Danh sách đầy đủ xem docs/api/rest.md § Audit.
 * - `targetType`/`targetId`: đối tượng bị tác động, vd `agent` /
 *   `<agent uuid>`, `message` / `<message uuid>`.
 * - `metadata`: JSONB chứa chi tiết phụ (vd `{ "reason": "..." }`) —
 *   chỉ metadata, không nội dung tin, không token.
 *
 * Retention: 30 ngày (hồ sơ phê duyệt). Job retention xóa row quá hạn.
 */
@Entity({ name: 'audit_logs' })
@Index(['actor', 'createdAt'])
@Index(['action', 'createdAt'])
@Index(['targetType', 'targetId'])
export class AuditLog {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid', default: '00000000-0000-4000-8000-000000000001' })
  tenantId!: string;

  /** Ai thực hiện: handle agent, `admin`, hoặc `system`. */
  @Column({ name: 'actor', type: 'varchar', length: 64 })
  actor!: string;

  /** Agent thực hiện (nếu có). NULL cho actor `system`. */
  @Column({ name: 'actor_agent_id', type: 'uuid', nullable: true })
  actorAgentId!: string | null;

  @ManyToOne(() => Agent, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'actor_agent_id' })
  actorAgent!: Agent | null;

  /** Hành động, vd `token.issue`, `message.purge`, `queue.dead_letter`. */
  @Column({ name: 'action', type: 'varchar', length: 128 })
  action!: string;

  /** Loại đối tượng, vd `agent`, `token`, `thread`, `message`, `queue_entry`. */
  @Column({ name: 'target_type', type: 'varchar', length: 64, nullable: true })
  targetType!: string | null;

  /** Id đối tượng (uuid hoặc chuỗi định danh). */
  @Column({ name: 'target_id', type: 'varchar', length: 255, nullable: true })
  targetId!: string | null;

  /** Chi tiết phụ dạng JSON — chỉ metadata, không nội dung tin/secret. */
  @Column({ name: 'metadata', type: 'jsonb', nullable: true })
  metadata!: Record<string, unknown> | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
