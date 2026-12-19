import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import type {
  MembershipStatus,
  OrganizationRole,
} from '../../identity/identity.types';

/**
 * Tenant-scoped role (spec §3/§3A.1): the four roles live here, per
 * organization — there is no global role on the human user. `user_id`
 * is the identity provider's stable user id (text, library-owned
 * table), so no FK to the library `user` table: Relay authorization
 * data must survive an IdP swap (spec §3A.2).
 */
@Entity({ name: 'organization_members' })
@Unique(['organizationId', 'userId'])
@Index(['userId'])
export class OrganizationMember {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'organization_id', type: 'uuid' })
  organizationId!: string;

  @Column({ name: 'user_id', type: 'text' })
  userId!: string;

  @Column({ name: 'role', type: 'varchar', length: 16 })
  role!: OrganizationRole;

  @Column({ name: 'status', type: 'varchar', length: 16, default: 'active' })
  status!: MembershipStatus;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
