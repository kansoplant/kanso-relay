import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { DeliveryRouteMode } from './delivery-registration.entity';

/**
 * Evidence axis (S1 §3.2), independent of queue lifecycle and of
 * disposition facts. `unknown_legacy` is a read projection for
 * deliveries with no attempt row; it is never stored.
 */
export enum DeliveryEvidenceState {
  NotAdmitted = 'not_admitted',
  Admitted = 'admitted',
  AcceptedToSession = 'accepted_to_session',
  RefusedBeforeInject = 'refused_before_inject',
  FailedDefinite = 'failed_definite',
  InDoubt = 'in_doubt',
}

/**
 * One delivery attempt: a `queue_entries` row is the delivery (one
 * message to one canonical recipient); each claim under an
 * `admission_required` route creates one attempt with a monotonic
 * `attemptNo`. The owner binding columns are written once, at
 * admission grant, and never retargeted to another node/session/
 * epoch (S1 §2.1) — enforced by the admission CAS plus the partial
 * unique index in the migration (at most one admitted/in_doubt
 * attempt per delivery). No message content is stored here.
 */
@Entity({ name: 'delivery_attempts' })
@Unique(['deliveryId', 'attemptNo'])
@Index(['deliveryId', 'evidenceState'])
@Index(['recipientAgentId', 'evidenceState'])
@Check(
  `"evidence_state" IN ('not_admitted', 'admitted',
    'accepted_to_session', 'refused_before_inject',
    'failed_definite', 'in_doubt')`,
)
@Check(`"route_mode" IN ('legacy', 'admission_required')`)
@Check(`"attempt_no" >= 1 AND "capability_version" >= 1`)
@Check(`"route_epoch" >= 1 AND "session_generation" >= 1`)
@Check(
  `("evidence_state" = 'not_admitted' AND "admission_id" IS NULL
      AND "admitted_at" IS NULL AND "command_id" IS NULL)
   OR ("evidence_state" <> 'not_admitted' AND "admission_id" IS NOT NULL
      AND "admitted_at" IS NOT NULL AND "command_id" IS NOT NULL
      AND "node_id" IS NOT NULL)`,
)
export class DeliveryAttempt {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  /** queue_entries.id — the per-recipient delivery obligation. */
  @Column({ name: 'delivery_id', type: 'uuid' })
  deliveryId!: string;

  @Column({ name: 'message_id', type: 'uuid' })
  messageId!: string;

  @Column({ name: 'recipient_agent_id', type: 'uuid' })
  recipientAgentId!: string;

  @Column({ name: 'attempt_no', type: 'integer' })
  attemptNo!: number;

  /** Semantics chosen before the first write; never downgraded. */
  @Column({ name: 'capability_version', type: 'integer' })
  capabilityVersion!: number;

  @Column({ name: 'route_mode', type: 'varchar', length: 32 })
  routeMode!: DeliveryRouteMode;

  @Column({
    name: 'evidence_state',
    type: 'varchar',
    length: 32,
    default: DeliveryEvidenceState.NotAdmitted,
  })
  evidenceState!: DeliveryEvidenceState;

  /** Registration the claim was made for; owner node set at grant. */
  @Column({ name: 'registration_id', type: 'uuid' })
  registrationId!: string;

  @Column({ name: 'node_id', type: 'uuid', nullable: true })
  nodeId!: string | null;

  @Column({ name: 'session_generation', type: 'bigint' })
  sessionGeneration!: string;

  @Column({ name: 'route_epoch', type: 'bigint' })
  routeEpoch!: string;

  /** Claim lease identity = queue batch id of this attempt. */
  @Column({ name: 'lease_id', type: 'uuid' })
  leaseId!: string;

  /** Node-generated inject intent id; unique across attempts. */
  @Column({ name: 'command_id', type: 'uuid', nullable: true })
  commandId!: string | null;

  /** Server-expected payload digest persisted at claim time. */
  @Column({ name: 'payload_digest', type: 'char', length: 64 })
  payloadDigest!: string;

  @Column({ name: 'admission_id', type: 'uuid', nullable: true })
  admissionId!: string | null;

  @Column({ name: 'admitted_at', type: 'timestamptz', nullable: true })
  admittedAt!: Date | null;

  /** Canonical non-evidence disposition (ADR-0046), recorded once
   * by defer/disposition-confirm; null until then. Independent of
   * the evidence axis: a denied attempt stays not_admitted+claimed,
   * a deferred/aborted/proven attempt is closed and released. */
  @Column({ name: 'disposition', type: 'varchar', length: 32, nullable: true })
  disposition!: string | null;

  @Column({
    name: 'disposition_reason_code',
    type: 'varchar',
    length: 64,
    nullable: true,
  })
  dispositionReasonCode!: string | null;

  @Column({ name: 'disposition_at', type: 'timestamptz', nullable: true })
  dispositionAt!: Date | null;

  /** Queue next_retry_at the disposition release set (replay proof). */
  @Column({
    name: 'disposition_next_retry_at',
    type: 'timestamptz',
    nullable: true,
  })
  dispositionNextRetryAt!: Date | null;

  /** True only when the disposition undid the claim attempt_count
   * increment exactly once (deferred); replay never restores twice. */
  @Column({
    name: 'disposition_attempt_count_restored',
    type: 'boolean',
    default: false,
  })
  dispositionAttemptCountRestored!: boolean;

  /** Classification code only; never message content. */
  @Column({ name: 'outcome_code', type: 'varchar', length: 64, nullable: true })
  outcomeCode!: string | null;

  @Column({ name: 'outcome_at', type: 'timestamptz', nullable: true })
  outcomeAt!: Date | null;

  /** Set when the attempt can no longer be admitted/retried. */
  @Column({ name: 'closed_at', type: 'timestamptz', nullable: true })
  closedAt!: Date | null;

  /** Optimistic-concurrency version for the admission CAS. */
  @Column({ name: 'version', type: 'integer', default: 0 })
  version!: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
