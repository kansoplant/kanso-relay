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
import { Agent } from './agent.entity';

/**
 * Một dòng allowlist: agent `sender` được phép nhắn cho agent `recipient`.
 *
 * Ngữ nghĩa (ADR-0009, quyết định M2):
 * - Sender CHƯA CÓ dòng allowlist nào = được phép nhắn mọi agent active
 *   (mặc định mở, thân thiện với bootstrap: đội nhỏ khởi tạo không bị kẹt).
 * - Khi admin đã ghi ít nhất một dòng cho sender, CHỈ những recipient
 *   trong danh sách mới được phép (danh sách khép kín).
 * - `PolicyService.canMessage()` là điểm kiểm tra duy nhất; Worker B/C
 *   gọi nó khi gửi tin, không tự đọc bảng này.
 *
 * Cặp (sender, recipient) là duy nhất. Xóa agent cascade xóa các dòng
 * liên quan. `createdByAgentId` ghi lại admin nào đã thêm dòng (phục vụ
 * truy vết; audit log `allowlist.add`/`allowlist.remove` là bản ghi chính).
 */
@Entity({ name: 'allowlist_entries' })
@Index(['senderAgentId'])
@Unique(['senderAgentId', 'recipientAgentId'])
export class AllowlistEntry {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid', default: '00000000-0000-4000-8000-000000000001' })
  tenantId!: string;

  @Column({ name: 'sender_agent_id', type: 'uuid' })
  senderAgentId!: string;

  @ManyToOne(() => Agent, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'sender_agent_id' })
  sender!: Agent;

  @Column({ name: 'recipient_agent_id', type: 'uuid' })
  recipientAgentId!: string;

  @ManyToOne(() => Agent, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'recipient_agent_id' })
  recipient!: Agent;

  /** Admin agent đã thêm dòng này (null khi thêm bởi `system`). */
  @Column({ name: 'created_by_agent_id', type: 'uuid', nullable: true })
  createdByAgentId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
