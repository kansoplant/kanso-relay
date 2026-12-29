import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * Append-only evidence ledger (S1 §8.2): admission grants, receipts,
 * outcomes, in_doubt holds, reconcile and redeliver facts. Rows are
 * never updated or deleted to rewrite history; a correction is a new
 * event. Metadata only — provider refs and account-home identity are
 * stored as SHA-256 hashes, and no column can hold message content,
 * a credential, or a filesystem path. Producer evidence is
 * idempotent on (attempt_id, evidence_id) via the partial unique
 * index in the migration.
 */
@Entity({ name: 'delivery_evidence_events' })
@Index(['deliveryId', 'createdAt'])
@Index(['attemptId', 'createdAt'])
@Check(`"actor_kind" IN ('node', 'operator', 'system')`)
export class DeliveryEvidenceEvent {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({ name: 'delivery_id', type: 'uuid' })
  deliveryId!: string;

  @Column({ name: 'attempt_id', type: 'uuid', nullable: true })
  attemptId!: string | null;

  @Column({ name: 'recipient_agent_id', type: 'uuid' })
  recipientAgentId!: string;

  /** Producer-stable evidence id; null for server-internal events. */
  @Column({ name: 'evidence_id', type: 'varchar', length: 128, nullable: true })
  evidenceId!: string | null;

  @Column({ name: 'event_kind', type: 'varchar', length: 48 })
  eventKind!: string;

  @Column({ name: 'from_state', type: 'varchar', length: 32, nullable: true })
  fromState!: string | null;

  @Column({ name: 'to_state', type: 'varchar', length: 32, nullable: true })
  toState!: string | null;

  @Column({ name: 'actor_kind', type: 'varchar', length: 16 })
  actorKind!: 'node' | 'operator' | 'system';

  /** Node id or operator agent id; never a token or handle secret. */
  @Column({ name: 'actor_id', type: 'uuid', nullable: true })
  actorId!: string | null;

  @Column({ name: 'node_id', type: 'uuid', nullable: true })
  nodeId!: string | null;

  @Column({ name: 'registration_id', type: 'uuid', nullable: true })
  registrationId!: string | null;

  @Column({ name: 'session_generation', type: 'bigint', nullable: true })
  sessionGeneration!: string | null;

  @Column({ name: 'route_epoch', type: 'bigint', nullable: true })
  routeEpoch!: string | null;

  @Column({ name: 'command_id', type: 'uuid', nullable: true })
  commandId!: string | null;

  @Column({ name: 'admission_id', type: 'uuid', nullable: true })
  admissionId!: string | null;

  @Column({ name: 'payload_digest', type: 'char', length: 64, nullable: true })
  payloadDigest!: string | null;

  /** SHA-256 of the canonical evidence payload (idempotency check). */
  @Column({
    name: 'evidence_payload_hash',
    type: 'char',
    length: 64,
    nullable: true,
  })
  evidencePayloadHash!: string | null;

  @Column({ name: 'provider_kind', type: 'varchar', length: 32, nullable: true })
  providerKind!: string | null;

  @Column({
    name: 'provider_session_ref_hash',
    type: 'char',
    length: 64,
    nullable: true,
  })
  providerSessionRefHash!: string | null;

  @Column({
    name: 'provider_thread_ref_hash',
    type: 'char',
    length: 64,
    nullable: true,
  })
  providerThreadRefHash!: string | null;

  @Column({
    name: 'account_home_identity_hash',
    type: 'char',
    length: 64,
    nullable: true,
  })
  accountHomeIdentityHash!: string | null;

  /** Classification code only; never message content. */
  @Column({ name: 'detail_code', type: 'varchar', length: 64, nullable: true })
  detailCode!: string | null;

  /** When the producer observed the fact (its clock, informational). */
  @Column({ name: 'observed_at', type: 'timestamptz', nullable: true })
  observedAt!: Date | null;

  /** Server receive time; the canonical timestamp for ordering. */
  @Column({ name: 'server_received_at', type: 'timestamptz' })
  serverReceivedAt!: Date;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
