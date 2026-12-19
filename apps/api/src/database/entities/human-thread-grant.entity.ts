import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * Per-thread view grant for a human (spec §5), replacing viewer-token
 * grants over time. Composite FKs in the migration bind the thread
 * and both members to the same organization; one active grant per
 * (organization, user, thread) is a partial unique index.
 */
@Entity({ name: 'human_thread_grants' })
@Index(['organizationId', 'userId'])
@Index(['threadId'])
export class HumanThreadGrant {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId!: string;

  @Column({ name: 'user_id', type: 'text' })
  userId!: string;

  @Column({ name: 'thread_id', type: 'uuid' })
  threadId!: string;

  @Column({ name: 'granted_by_user_id', type: 'text', nullable: true })
  grantedByUserId!: string | null;

  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt!: Date | null;

  /** Issuance justification (manual grants); null for invite grants. */
  @Column({ name: 'reason', type: 'varchar', length: 500, nullable: true })
  reason!: string | null;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;

  @Column({ name: 'revoked_by_user_id', type: 'text', nullable: true })
  revokedByUserId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

/** View grant pre-assigned on an invite, applied on accept (spec §5). */
@Entity({ name: 'human_invite_grants' })
@Index(['organizationId'])
export class HumanInviteGrant {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'invite_id', type: 'uuid' })
  inviteId!: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId!: string;

  @Column({ name: 'thread_id', type: 'uuid' })
  threadId!: string;

  /** Optional grant expiry, carried to human_thread_grants on accept. */
  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true })
  expiresAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
