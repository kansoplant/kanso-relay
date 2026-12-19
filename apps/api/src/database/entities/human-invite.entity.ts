import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { OrganizationRole } from '../../identity/identity.types';

export type HumanInviteStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

/**
 * Invite (spec §5): belongs to exactly one organization, intended
 * role in that organization only. Only the token hash is stored.
 * One pending invite per (organization, normalized email) is a
 * partial unique index in the migration. Invite API/UI is Slice 2;
 * the table lands in Slice 1 with the tenant model.
 */
@Entity({ name: 'human_invites' })
@Index(['email'])
@Index(['organizationId', 'status'])
export class HumanInvite {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId!: string;

  /** Normalized (lowercase) invited email. */
  @Column({ name: 'email', type: 'varchar', length: 320 })
  email!: string;

  @Column({ name: 'role', type: 'varchar', length: 16 })
  role!: OrganizationRole;

  @Column({ name: 'token_hash', type: 'varchar', length: 128 })
  tokenHash!: string;

  @Column({ name: 'invited_by_user_id', type: 'text', nullable: true })
  invitedByUserId!: string | null;

  @Column({ name: 'status', type: 'varchar', length: 16, default: 'pending' })
  status!: HumanInviteStatus;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt!: Date;

  @Column({ name: 'accepted_at', type: 'timestamptz', nullable: true })
  acceptedAt!: Date | null;

  @Column({ name: 'accepted_user_id', type: 'text', nullable: true })
  acceptedUserId!: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
