import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, Unique, UpdateDateColumn } from 'typeorm';
import { Agent } from './agent.entity';
/** M8.5 profile preferences per identity; no login/security data (M9). */
@Entity({ name: 'profile_preferences' }) @Unique(['agentId']) @Index(['agentId'])
export class ProfilePreference {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'agent_id', type: 'uuid' }) agentId!: string;
  @ManyToOne(() => Agent, { onDelete: 'CASCADE' }) @JoinColumn({ name: 'agent_id' }) agent!: Agent;
  @Column({ type: 'varchar', length: 16, default: 'system' }) theme!: 'system'|'light'|'dark';
  @Column({ type: 'varchar', length: 16, default: 'comfortable' }) density!: 'comfortable'|'compact';
  @Column({ type: 'varchar', length: 8, default: 'vi' }) language!: 'vi'|'en';
  @Column({ name: 'notifications_enabled', type: 'boolean', default: true }) notificationsEnabled!: boolean;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}
