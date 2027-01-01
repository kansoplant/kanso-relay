import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

export enum DeliveryRegistrationStatus {
  Active = 'active',
  Superseded = 'superseded',
  Revoked = 'revoked',
}

export enum DeliveryRouteMode {
  Legacy = 'legacy',
  AdmissionRequired = 'admission_required',
}

/**
 * Binding agent recipient <-> provider session target <-> account
 * home, declared by a node and accepted by an operator (S1 §8.3).
 * Provider session/thread refs and the account-home identity are
 * stored only as SHA-256 hashes of the opaque values the node
 * presents; raw session ids and filesystem paths never reach the
 * database, audit log or Monitor. `sessionGeneration` increases
 * monotonically per (node, recipient, provider) and is never reused.
 */
@Entity({ name: 'delivery_registrations' })
@Index(['nodeId', 'status'])
@Index(['recipientAgentId', 'status'])
@Index('UQ_delivery_registrations_launch_scope', [
  'tenantId',
  'nodeId',
  'recipientAgentId',
  'launchId',
], { unique: true, where: '"launch_id" IS NOT NULL' })
@Check(`"status" IN ('active', 'superseded', 'revoked')`)
@Check(`"session_generation" >= 1`)
@Check(
  `("launch_id" IS NULL AND "registration_request_hash" IS NULL) ` +
    `OR ("launch_id" IS NOT NULL ` +
    `AND "registration_request_hash" IS NOT NULL ` +
    `AND "registration_request_hash" ~ '^[0-9a-f]{64}$')`,
)
export class DeliveryRegistration {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({ name: 'node_id', type: 'uuid' })
  nodeId!: string;

  /** Canonical recipient identity (agents.id), never the handle. */
  @Column({ name: 'recipient_agent_id', type: 'uuid' })
  recipientAgentId!: string;

  @Column({ name: 'provider_kind', type: 'varchar', length: 32 })
  providerKind!: string;

  /** SHA-256 hex of the opaque provider session ref. */
  @Column({ name: 'provider_session_ref_hash', type: 'char', length: 64 })
  providerSessionRefHash!: string;

  /** SHA-256 hex of the opaque provider thread ref, when the
   * provider has threads. Receipts must match it when set. */
  @Column({
    name: 'provider_thread_ref_hash',
    type: 'char',
    length: 64,
    nullable: true,
  })
  providerThreadRefHash!: string | null;

  /** SHA-256 hex of the opaque account-home identity. */
  @Column({ name: 'account_home_identity_hash', type: 'char', length: 64 })
  accountHomeIdentityHash!: string;

  @Column({ name: 'session_generation', type: 'bigint' })
  sessionGeneration!: string;

  /** Registration generation returned on claim/grant provenance
   * (G5); issued from the same monotonic counter as
   * sessionGeneration at provisioning, never reused. */
  @Column({ name: 'registration_generation', type: 'bigint' })
  registrationGeneration!: string;

  /** Journal continuity anchor (G3): last journal position the
   * server has seen for this registration, validated monotonically
   * by outstanding-check and admission. All four null until first
   * presentation; a different journal id never replaces it. */
  @Column({ name: 'journal_id', type: 'varchar', length: 128, nullable: true })
  journalId!: string | null;

  @Column({ name: 'journal_last_seq', type: 'bigint', nullable: true })
  journalLastSeq!: string | null;

  @Column({ name: 'journal_last_hash', type: 'char', length: 64, nullable: true })
  journalLastHash!: string | null;

  @Column({
    name: 'journal_anchor_updated_at',
    type: 'timestamptz',
    nullable: true,
  })
  journalAnchorUpdatedAt!: Date | null;

  /** Daemon-minted local launch id (ADR-0048): idempotency key
   * for registration creation, unique per (tenant, node,
   * recipient) when present. Null on legacy registrations created
   * without one; never a server generation. */
  @Column({ name: 'launch_id', type: 'uuid', nullable: true })
  launchId!: string | null;

  /** Canonical hash of the create payload the launchId was first
   * presented with; a replay must match it exactly or conflict.
   * Set iff launchId is set. */
  @Column({
    name: 'registration_request_hash',
    type: 'char',
    length: 64,
    nullable: true,
  })
  registrationRequestHash!: string | null;

  @Column({
    name: 'status',
    type: 'varchar',
    length: 16,
    default: DeliveryRegistrationStatus.Active,
  })
  status!: DeliveryRegistrationStatus;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}

/**
 * Route ownership per canonical recipient (S1 §1.4, §8.3). No row
 * means `legacy` at epoch 0 — the expand-only default, so existing
 * recipients keep legacy behaviour after migration. Every cutover
 * (either direction) increments `routeEpoch`; a stale epoch loses
 * admission/renew/outcome rights even if its process is alive.
 */
@Entity({ name: 'delivery_route_ownership' })
@Check(`"route_mode" IN ('legacy', 'admission_required')`)
@Check(`"route_epoch" >= 1`)
@Check(
  `"route_mode" = 'legacy' OR "registration_id" IS NOT NULL`,
)
export class DeliveryRouteOwnership {
  @Column({ name: 'recipient_agent_id', type: 'uuid', primary: true })
  recipientAgentId!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({
    name: 'route_mode',
    type: 'varchar',
    length: 32,
    default: DeliveryRouteMode.Legacy,
  })
  routeMode!: DeliveryRouteMode;

  @Column({ name: 'route_epoch', type: 'bigint' })
  routeEpoch!: string;

  /** Registration allowed to claim/admit when admission_required. */
  @Column({ name: 'registration_id', type: 'uuid', nullable: true })
  registrationId!: string | null;

  /** Agent id of the operator who last cut the route over. */
  @Column({ name: 'updated_by_agent_id', type: 'uuid', nullable: true })
  updatedByAgentId!: string | null;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
