import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { AgentToken } from './agent-token.entity';
import { Message } from './message.entity';
import { ThreadMember } from './thread-member.entity';

/**
 * Trạng thái của một agent trong Relay.
 * - `active`: được phép xác thực và nhắn tin (theo allowlist ở tầng service).
 * - `suspended`: tạm khóa — token hiện có bị từ chối xác thực cho tới khi
 *   admin mở lại. Không xóa agent để giữ lại lịch sử audit/queue.
 */
export enum AgentStatus {
  Active = 'active',
  Suspended = 'suspended',
}

/**
 * Danh tính của một kết nối (một Muse agent) trong KANSO Relay.
 *
 * Một agent có đúng một mailbox, nhận diện bằng `handle` (vd `muse-hanah`,
 * `muse-peter`, `muse-ethan`). Handle là định danh ổn định dùng trong API/MCP
 * (`to`, `from`, `recipient_agent_id` đều tham chiếu tới agent qua id;
 * handle chỉ dùng để hiển thị và tra cứu).
 *
 * Không lưu bất kỳ secret hay nội dung tin nhắn nào ở bảng này.
 */
@Entity({ name: 'agents' })
@Index(['status'])
export class Agent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  /**
   * Handle duy nhất, dạng slug chữ thường, vd `muse-hanah`.
   * Client (MCP/REST) dùng handle để chỉ định người nhận; server dịch
   * handle -> id trước khi ghi message/queue entry.
   */
  @Column({ name: 'handle', type: 'varchar', length: 64, unique: true })
  handle!: string;

  /** Tên hiển thị gọn, vd `Hanah`. Không dùng để định danh. */
  @Column({ name: 'display_name', type: 'varchar', length: 128, nullable: true })
  displayName!: string | null;

  /** Chức danh, vd `Chief Agent` (Owner 2026-12-25). Hiển thị ở
   *  dòng phụ dưới tên; không dùng để định danh hay phân quyền. */
  @Column({ name: 'title', type: 'varchar', length: 128, nullable: true })
  title!: string | null;

  @Column({ name: 'status', 
    type: 'enum',
    enum: AgentStatus,
    enumName: 'agent_status',
    default: AgentStatus.Active,
  })
  status!: AgentStatus;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;

  // ---- Relations ---------------------------------------------------------

  @OneToMany(() => AgentToken, (token) => token.agent)
  tokens!: AgentToken[];

  @OneToMany(() => ThreadMember, (member) => member.agent)
  threadMemberships!: ThreadMember[];

  @OneToMany(() => Message, (message) => message.sender)
  sentMessages!: Message[];
}
