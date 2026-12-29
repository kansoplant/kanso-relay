import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

export enum DeliveryNodeStatus {
  Active = 'active',
  Revoked = 'revoked',
}

/**
 * A registered local node (daemon/sidecar) for the S1 admission
 * contract. The node credential is separate from agent/admin/viewer
 * tokens: only its SHA-256 hash is stored, the plaintext (`kn_` +
 * 32 random bytes) is shown once at provisioning. A node may attest
 * admission/evidence only for registrations it owns; it can never
 * ACK, redeliver or reconcile (spec S1 §5.3, §12).
 */
@Entity({ name: 'delivery_nodes' })
@Index(['tenantId', 'status'])
@Check(`"status" IN ('active', 'revoked')`)
@Check(
  `("status" = 'active' AND "revoked_at" IS NULL)
   OR ("status" = 'revoked' AND "revoked_at" IS NOT NULL)`,
)
export class DeliveryNode {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  /** Operator-chosen label; never a credential or host path. */
  @Column({ name: 'name', type: 'varchar', length: 128 })
  name!: string;

  /** SHA-256 hex of the node token — the only form ever stored. */
  @Column({ name: 'token_hash', type: 'char', length: 64, unique: true })
  tokenHash!: string;

  @Column({ name: 'token_prefix', type: 'varchar', length: 12 })
  tokenPrefix!: string;

  @Column({
    name: 'status',
    type: 'varchar',
    length: 16,
    default: DeliveryNodeStatus.Active,
  })
  status!: DeliveryNodeStatus;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
