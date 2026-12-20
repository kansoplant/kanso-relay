import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { MailOutboxStatus } from '../../identity/invite.types';

/**
 * Transactional mail outbox (M9 Slice 2): written in the same DB
 * transaction as the invite + hash + grants + audit, so an invite
 * never exists without a deliverable mail row (and vice versa).
 * The action URL is AES-256-GCM ciphertext (IDENTITY_OUTBOX_KEY),
 * wiped on sent/failed/cancelled; raw invite tokens are never
 * stored (human_invites keeps only the hash). Bounded retry:
 * attempts <= max_attempts with backoff, terminal `failed` is
 * visible on the invite DTO. The only delivery adapter today is
 * the sink, which discards the URL (spec §8).
 */
@Entity({ name: 'identity_mail_outbox' })
@Index(['status', 'nextAttemptAt'])
@Index(['inviteId'])
export class IdentityMailOutbox {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  /** Null for password-reset mail (Slice 4, account-level). */
  @Column({ name: 'organization_id', type: 'uuid', nullable: true })
  organizationId!: string | null;

  /** Null for password-reset mail; set exactly for invite mail. */
  @Column({ name: 'invite_id', type: 'uuid', nullable: true })
  inviteId!: string | null;

  @Column({ name: 'kind', type: 'varchar', length: 32, default: 'invite' })
  kind!: string;

  @Column({ name: 'recipient_email', type: 'varchar', length: 320 })
  recipientEmail!: string;

  @Column({ name: 'payload_ciphertext', type: 'text', nullable: true })
  payloadCiphertext!: string | null;

  @Column({ name: 'status', type: 'varchar', length: 16, default: 'pending' })
  status!: MailOutboxStatus;

  @Column({ name: 'attempts', type: 'int', default: 0 })
  attempts!: number;

  @Column({ name: 'max_attempts', type: 'int', default: 5 })
  maxAttempts!: number;

  @Column({ name: 'next_attempt_at', type: 'timestamptz' })
  nextAttemptAt!: Date;

  /** Stable error code only (e.g. mail_send_failed); no message. */
  @Column({ name: 'last_error_code', type: 'varchar', length: 64, nullable: true })
  lastErrorCode!: string | null;

  @Column({ name: 'sent_at', type: 'timestamptz', nullable: true })
  sentAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}

/**
 * One-time server-bound Google-accept binding (Slice 2): created
 * only after a pending invite token is presented, held in an
 * HttpOnly cookie as a random secret (hash stored here), consumed
 * atomically with invite acceptance. Binds the OAuth callback
 * session to exactly one invite; 10-minute TTL.
 */
@Entity({ name: 'identity_invite_bindings' })
@Index(['inviteId'])
export class IdentityInviteBinding {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'invite_id', type: 'uuid' })
  inviteId!: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId!: string;

  @Column({ name: 'secret_hash', type: 'varchar', length: 128 })
  secretHash!: string;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt!: Date;

  @Column({ name: 'consumed_at', type: 'timestamptz', nullable: true })
  consumedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
