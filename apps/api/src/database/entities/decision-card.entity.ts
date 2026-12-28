import {
  Check,
  Column,
  Entity,
  Index,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

/**
 * Decision-card state (spec M9 §4.8) — opaque metadata only.
 *
 * Card content (question, context, option ids/labels, deciders,
 * chosen option) exists solely inside the encrypted canonical
 * request/response messages. These tables therefore carry no
 * plaintext content column: only ids, principal refs, status and
 * timestamps. Options/deciders are read back from the decrypted
 * request message inside the resolve transaction, and the chosen
 * option from the decrypted response message for projections.
 *
 * Three rows per card at most:
 * - `decision_cards`: full state, kept until the artifact guarantee
 *   (creation + 90 days, or max(expires, terminal) + 7 days).
 * - `decision_tombstones`: minimal final-state record kept forever
 *   so a late resolve still answers the terminal error instead of
 *   `decision_not_found`. No principal, no idempotency key, no
 *   content — only decision/thread ids, final status, timestamps.
 * - `decision_idempotency`: one row per (card, principal, key) that
 *   produced a terminal result. Key and option are HMAC hashes, so
 *   the table cannot be read as a record of who chose what.
 */
export type DecisionCardStatus =
  | 'pending'
  | 'resolved'
  | 'expired'
  | 'cancelled';

@Entity({ name: 'decision_cards' })
@Index(['threadId', 'status'])
@Index(['status', 'expiresAt'])
@Index(['artifactGuaranteeUntil'])
@Unique(['requestMessageId'])
@Check(
  `"status" IN ('pending', 'resolved', 'expired', 'cancelled')`,
)
@Check(
  `("status" = 'pending' AND "terminal_at" IS NULL
      AND "response_message_id" IS NULL)
   OR ("status" = 'resolved' AND "terminal_at" IS NOT NULL
      AND "response_message_id" IS NOT NULL
      AND "resolved_by_kind" IS NOT NULL
      AND "resolved_by_id" IS NOT NULL)
   OR ("status" IN ('expired', 'cancelled')
      AND "terminal_at" IS NOT NULL
      AND "response_message_id" IS NULL)`,
)
@Check(`"requester_kind" IN ('human', 'agent')`)
export class DecisionCard {
  /** Client-supplied, globally unique, immutable card id. */
  @PrimaryColumn({ name: 'decision_id', type: 'uuid' })
  decisionId!: string;

  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({ name: 'thread_id', type: 'uuid' })
  threadId!: string;

  @Column({ name: 'request_message_id', type: 'uuid' })
  requestMessageId!: string;

  @Column({ name: 'response_message_id', type: 'uuid', nullable: true })
  responseMessageId!: string | null;

  @Column({ name: 'requester_kind', type: 'varchar', length: 16 })
  requesterKind!: 'human' | 'agent';

  /** Agent UUID or identity user id, per `requesterKind`. */
  @Column({ name: 'requester_id', type: 'text' })
  requesterId!: string;

  @Column({ name: 'status', type: 'varchar', length: 16, default: 'pending' })
  status!: DecisionCardStatus;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt!: Date;

  /** Resolve/cancel instant; for expiry, the `expires_at` instant. */
  @Column({ name: 'terminal_at', type: 'timestamptz', nullable: true })
  terminalAt!: Date | null;

  @Column({ name: 'resolved_by_kind', type: 'varchar', length: 16, nullable: true })
  resolvedByKind!: 'human' | 'agent' | null;

  @Column({ name: 'resolved_by_id', type: 'text', nullable: true })
  resolvedById!: string | null;

  /**
   * Retention floor for every artifact of this card. Transport TTL
   * (ACK + 24 h, unacked 7 days, dead-letter) must not delete the
   * request/response messages, this row or idempotency rows before
   * it; retention purges them only after it, leaving the tombstone.
   */
  @Column({ name: 'artifact_guarantee_until', type: 'timestamptz' })
  artifactGuaranteeUntil!: Date;
}

/** Indefinite minimal tombstone; see class doc above. */
@Entity({ name: 'decision_tombstones' })
@Index(['threadId'])
@Check(`"status" IN ('resolved', 'expired', 'cancelled')`)
export class DecisionTombstone {
  @PrimaryColumn({ name: 'decision_id', type: 'uuid' })
  decisionId!: string;

  /** Opaque thread binding for the path/access checks only. */
  @Column({ name: 'thread_id', type: 'uuid' })
  threadId!: string;

  @Column({ name: 'status', type: 'varchar', length: 16 })
  status!: Exclude<DecisionCardStatus, 'pending'>;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt!: Date;

  @Column({ name: 'terminal_at', type: 'timestamptz' })
  terminalAt!: Date;
}

/** Original-result record for idempotent resolve/cancel retries. */
@Entity({ name: 'decision_idempotency' })
@Unique(['decisionId', 'principalKind', 'principalId', 'idempotencyKeyHash'])
@Index(['decisionId'])
@Check(`"principal_kind" IN ('human', 'agent')`)
@Check(`"action" IN ('resolve', 'cancel')`)
@Check(`"result_status" IN ('resolved', 'cancelled')`)
export class DecisionIdempotency {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'decision_id', type: 'uuid' })
  decisionId!: string;

  @Column({ name: 'principal_kind', type: 'varchar', length: 16 })
  principalKind!: 'human' | 'agent';

  @Column({ name: 'principal_id', type: 'text' })
  principalId!: string;

  /** HMAC-SHA256 hex of the client idempotency key. */
  @Column({ name: 'idempotency_key_hash', type: 'char', length: 64 })
  idempotencyKeyHash!: string;

  @Column({ name: 'action', type: 'varchar', length: 16 })
  action!: 'resolve' | 'cancel';

  /** HMAC-SHA256 hex of the chosen option id; null for cancel. */
  @Column({ name: 'option_id_hash', type: 'char', length: 64, nullable: true })
  optionIdHash!: string | null;

  @Column({ name: 'result_status', type: 'varchar', length: 16 })
  resultStatus!: 'resolved' | 'cancelled';

  @Column({ name: 'response_message_id', type: 'uuid', nullable: true })
  responseMessageId!: string | null;

  @Column({ name: 'terminal_at', type: 'timestamptz' })
  terminalAt!: Date;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
}
