import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { Agent } from './agent.entity';

/**
 * Recipient mailbox fence (ADR-0044): at most one row per
 * (tenant, recipient). While `open` and unexpired, only the one
 * allowed (sender, idempotency key) send may enqueue to this
 * recipient, and that send seals the fence in the same transaction;
 * every other enqueue is rejected. `sealed` keeps rejecting until
 * release or expiry. The row is reused across epochs (`epoch`
 * increments on every acquire) so a stale release cannot match a
 * newer fence. No message content is stored here.
 */
export enum MailboxFenceState {
  Open = 'open',
  Sealed = 'sealed',
  Released = 'released',
}

@Entity({ name: 'mailbox_fences' })
@Unique(['tenantId', 'recipientAgentId'])
@Check(`"state" IN ('open', 'sealed', 'released')`)
@Check(`"epoch" >= 1`)
export class MailboxFence {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({ name: 'recipient_agent_id', type: 'uuid' })
  recipientAgentId!: string;

  @ManyToOne(() => Agent, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'recipient_agent_id' })
  recipient!: Agent;

  /** Monotonic per recipient; increments on every acquire. */
  @Column({ name: 'epoch', type: 'bigint', default: 1 })
  epoch!: string;

  @Column({
    name: 'state',
    type: 'varchar',
    length: 16,
    default: MailboxFenceState.Open,
  })
  state!: MailboxFenceState;

  @Column({ name: 'allowed_sender_agent_id', type: 'uuid' })
  allowedSenderAgentId!: string;

  @Column({ name: 'allowed_idempotency_key', type: 'varchar', length: 128 })
  allowedIdempotencyKey!: string;

  /** Message that consumed the fence (set when it seals). */
  @Column({ name: 'consumed_message_id', type: 'uuid', nullable: true })
  consumedMessageId!: string | null;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt!: Date;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
