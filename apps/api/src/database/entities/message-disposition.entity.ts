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
import { Message } from './message.entity';

export enum MessageDisposition {
  Quarantined = 'quarantined',
  Rejected = 'rejected',
}

export enum DispositionReasonCode {
  UntrustedSender = 'untrusted_sender',
}

/**
 * Recipient-reported disposition metadata (ADR-0031): the receiving
 * adapter quarantined/rejected the message locally because the
 * sender is not on its trusted list. Relay stores only this
 * metadata; it never infers trust or decides quarantine itself.
 * One row per (message, recipient agent); a conflicting report for
 * the same key is rejected without overwrite.
 */
@Entity({ name: 'message_dispositions' })
@Unique(['messageId', 'recipientAgentId'])
@Index(['messageId'])
export class MessageDispositionRecord {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({ name: 'message_id', type: 'uuid' })
  messageId!: string;

  @ManyToOne(() => Message, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'message_id' })
  message!: Message;

  @Column({ name: 'recipient_agent_id', type: 'uuid' })
  recipientAgentId!: string;

  @ManyToOne(() => Agent, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'recipient_agent_id' })
  recipient!: Agent;

  @Column({
    name: 'disposition',
    type: 'enum',
    enum: MessageDisposition,
    enumName: 'message_disposition',
  })
  disposition!: MessageDisposition;

  @Column({
    name: 'reason_code',
    type: 'enum',
    enum: DispositionReasonCode,
    enumName: 'disposition_reason_code',
  })
  reasonCode!: DispositionReasonCode;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
