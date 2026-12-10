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

  @Column({ name: 'agent_id', type: 'uuid' })
  agentId!: string;

  @ManyToOne(() => Agent, (agent) => agent.threadMemberships, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'agent_id' })
  agent!: Agent;

  @CreateDateColumn({ name: 'joined_at', type: 'timestamptz' })
  joinedAt!: Date;
}
