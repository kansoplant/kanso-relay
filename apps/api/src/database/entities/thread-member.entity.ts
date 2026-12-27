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
import { Thread } from './thread.entity';

/**
 * Thành viên của một thread. Một agent chỉ đọc/gửi được tin trong thread
 * mà mình là thành viên — kiểm tra membership ở tầng service (M2) dựa
 * trên bảng này.
 */
@Entity({ name: 'thread_members' })
@Unique(['threadId', 'agentId'])
@Index(['agentId'])
export class ThreadMember {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'thread_id', type: 'uuid' })
  threadId!: string;

  @ManyToOne(() => Thread, (thread) => thread.members, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'thread_id' })
  thread!: Thread;

  /** Principal kind (ADR-0033): exactly one of agentId/humanUserId set. */
  @Column({ name: 'principal_kind', type: 'varchar', length: 16, default: 'agent' })
  principalKind!: 'agent' | 'human';

  @Column({ name: 'agent_id', type: 'uuid', nullable: true })
  agentId!: string | null;

  @Column({ name: 'human_user_id', type: 'text', nullable: true })
  humanUserId!: string | null;

  /** Human display-name snapshot at join time (agents use their row). */
  @Column({ name: 'human_display_name', type: 'varchar', length: 128, nullable: true })
  humanDisplayName!: string | null;

  /** Tenant pin set by new writers; null only on legacy agent rows. */
  @Column({ name: 'tenant_id', type: 'uuid', nullable: true })
  tenantId!: string | null;

  @ManyToOne(() => Agent, (agent) => agent.threadMemberships, {
    onDelete: 'CASCADE', nullable: true,
  })
  @JoinColumn({ name: 'agent_id' })
  agent!: Agent | null;

  @CreateDateColumn({ name: 'joined_at', type: 'timestamptz' })
  joinedAt!: Date;
}
