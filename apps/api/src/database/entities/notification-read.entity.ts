import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, Unique } from 'typeorm';
import { Agent } from './agent.entity';
/** Per-identity read marker for a derived Relay notification; separate from delivery ACK. */
@Entity({ name: 'notification_reads' })
@Unique(['agentId', 'notificationKey'])
@Index(['agentId'])
export class NotificationRead {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'agent_id', type: 'uuid' }) agentId!: string;
  @ManyToOne(() => Agent, { onDelete: 'CASCADE' }) @JoinColumn({ name: 'agent_id' }) agent!: Agent;
  @Column({ name: 'notification_key', type: 'varchar', length: 255 }) notificationKey!: string;
  @Column({ name: 'read_at', type: 'timestamptz' }) readAt!: Date;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
}
