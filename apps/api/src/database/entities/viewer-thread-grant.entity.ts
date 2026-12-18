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
import { Thread } from './thread.entity';
import { ViewerToken } from './viewer-token.entity';

/** Per-token, per-thread read permission for non-participant monitoring. */
@Entity({ name: 'viewer_thread_grants' })
@Index(['viewerTokenId', 'threadId'])
@Index(['threadId'])
export class ViewerThreadGrant {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid', default: '00000000-0000-4000-8000-000000000001' })
  tenantId!: string;

  @Column({ name: 'viewer_token_id', type: 'uuid' })
  viewerTokenId!: string;

  @ManyToOne(() => ViewerToken, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'viewer_token_id' })
  viewerToken!: ViewerToken;

  @Column({ name: 'thread_id', type: 'uuid' })
  threadId!: string;

  @ManyToOne(() => Thread, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'thread_id' })
  thread!: Thread;

  @Column({ name: 'granted_by_agent_id', type: 'uuid', nullable: true })
  grantedByAgentId!: string | null;

  @ManyToOne(() => Agent, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'granted_by_agent_id' })
  grantedBy!: Agent | null;

  @Column({ name: 'reason', type: 'varchar', length: 500 })
  reason!: string;

  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt!: Date | null;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
