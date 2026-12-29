import localNodeContractSchema from './local-node-contract.schema.json';
import type { PoolLeaseRequirement } from './local-node-pool-contract';

/**
 * Local Node shared contract — pure types, enums and mapping tables.
 *
 * Scope (2026-12-29 parallel slice, base main 97ed078): the vocabulary
 * shared by the S1 admission/evidence server slice, the sidecar journal
 * slice and the Codex B wrapper slice, so the three stop drifting apart
 * on names. This module is data only: no I/O, no admission decision, no
 * evidence projection, no inject, no Pool call. Enforcement stays with
 * the owning slice; this contract only fixes what the words mean.
 *
 * Requirements covered (R1–R6):
 * - R1 IDs: canonical identifier names and who mints each one.
 * - R2 Enums: the three independent state axes plus evidence/route codes.
 * - R3 Binding: delivery-owner, registration and receipt binding shapes.
 * - R4 Actor: actor kinds and the attestation capability matrix (data).
 * - R5 Pool mapping: in `local-node-pool-contract.ts` (ownership/
 *   fencing verdicts, session lease lifecycle).
 * - R6 Schema/fixtures: JSON Schema + pure validators (validation file)
 *   and shared test fixtures, so every slice tests against one corpus.
 *
 * Canonical-name decisions where the parallel slices diverged:
 * - `registrationGeneration` (local static registration generation)
 *   and `sessionGeneration` (server target-session generation) are
 *   two different counters in two different scopes (appendix §2.2).
 *   An attempt binds BOTH; a mismatch in either is stale. They are
 *   branded types so one can never be passed where the other is
 *   meant, and neither is an alias of the other. The bare
 *   `generation` used by the wrapper is ambiguous and not an alias.
 * - `homeIdentityLocal` is the local-only home identity and never
 *   leaves the machine; `accountHomeIdentity` is the distinct
 *   opaque, server-safe home identity registered for comparison.
 *   They are branded types, never aliases of each other, and neither
 *   is an absolute path, email or credential. `homeRef` is the local
 *   bare reference (e.g. `.codex-2`) and likewise never leaves the
 *   machine. The bare `homeIdentity` is ambiguous and not an alias.
 * - `claimLeaseId` (server queue lease) and `poolLeaseRef` (Pool
 *   account lease) are different leases; the overloaded bare
 *   `leaseId` used by the wrapper for Pool and by S1 for the claim
 *   must not be reused.
 * - `routeEpoch` (server route-ownership fencing) and Pool
 *   `fencingEpoch` are different counters from different authorities.
 * - Pool lease shapes, ownership/fencing verdicts and the session
 *   lease renew/release lifecycle live in `local-node-pool-contract.ts`.
 * - `recipientId` is the canonical recipient identity; a display
 *   handle is never a binding key (`recipientAgentId` maps to it).
 */
export const LOCAL_NODE_CONTRACT_JSON_SCHEMA = localNodeContractSchema;

/** Semantics version an attempt selects before its first write. */
export const DELIVERY_CAPABILITY_VERSION = 1;

// ---------------------------------------------------------------- R1: IDs
// Server-minted IDs are UUIDs. Producer-minted IDs (command/evidence)
// are bounded opaque strings minted once and reused verbatim on retry.
export type MessageId = string;
export type RecipientId = string;
export type DeliveryId = string;
export type AttemptId = string;
export type CommandId = string;
export type AdmissionId = string;
export type EvidenceId = string;
export type NodeId = string;
export type RegistrationId = string;
export type ClaimLeaseId = string;
/** SHA-256 hex of the canonical payload; never the payload itself. */
export type PayloadDigest = string;
/** S1 attempt/ciphertext binding digest (bare hex); not content hash. */
export type ServerDeliveryBindingDigest = string & {
  readonly __brand: 'ServerDeliveryBindingDigest';
};
/** SHA-256 of exact submitted plaintext, `sha256:`-prefixed. */
export type SubmittedContentDigest = string & {
  readonly __brand: 'SubmittedContentDigest';
};
/**
 * Local static registration generation (appendix §2.2). Branded so it
 * cannot be substituted for `SessionGeneration` at compile time.
 */
export type RegistrationGeneration = number & {
  readonly __brand: 'RegistrationGeneration';
};
/**
 * Server target-session generation (appendix §2.2), a different
 * counter from `RegistrationGeneration`; an attempt binds both.
 */
export type SessionGeneration = number & {
  readonly __brand: 'SessionGeneration';
};
/**
 * Local-only home identity; never sent to the server and never an
 * alias of `AccountHomeIdentity`. Branded to keep the two apart.
 */
export type HomeIdentityLocal = string & {
  readonly __brand: 'HomeIdentityLocal';
};
/** Opaque/redacted home identity safe to store server-side. */
export type AccountHomeIdentity = string & {
  readonly __brand: 'AccountHomeIdentity';
};
/** Local bare home reference (e.g. `.codex-2`); never sent to server. */
export type HomeRef = string;

/** Who mints each ID; retry rules follow from the minter. */
export const ID_MINTERS = {
  messageId: 'server',
  recipientId: 'server',
  deliveryId: 'server',
  attemptId: 'server',
  admissionId: 'server',
  nodeId: 'server',
  registrationId: 'server',
  claimLeaseId: 'server',
  commandId: 'node',
  evidenceId: 'node',
} as const;

// -------------------------------------------------------------- R2: Enums
/** Axis A — queue lifecycle of a delivery (server-owned). */
export const QUEUE_LIFECYCLES = [
  'pending',
  'claimed',
  'acked',
  'dead_letter',
  'expired',
] as const;
export type QueueLifecycle = (typeof QUEUE_LIFECYCLES)[number];
export const TERMINAL_QUEUE_LIFECYCLES: readonly QueueLifecycle[] = [
  'acked',
  'dead_letter',
  'expired',
];

/** Axis B — delivery evidence per attempt. Never infer axis A from B. */
export const EVIDENCE_STATES = [
  'not_admitted',
  'admitted',
  'accepted_to_session',
  'refused_before_inject',
  'failed_definite',
  'in_doubt',
  'admission_denied',
  'unknown_legacy',
] as const;
export type EvidenceState = (typeof EVIDENCE_STATES)[number];

/** Axis C — disposition/processing facts, adapter-reported. */
export const DISPOSITION_FACTS = [
  'held',
  'quarantined',
  'deferred_busy',
  'processing_heartbeat',
  'replied',
  'no_effect_disposition',
] as const;
export type DispositionFact = (typeof DISPOSITION_FACTS)[number];

/** Presence is three levels; daemon heartbeat never implies `ready`. */
export const PRESENCE_LEVELS = ['node_reachable', 'session_live', 'ready'] as const;
export type PresenceLevel = (typeof PRESENCE_LEVELS)[number];

export const EVIDENCE_KINDS = [
  'accepted_to_session',
  'refused_before_inject',
  'failed_definite',
  'in_doubt_report',
  'reconcile_fact',
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** Producer's side-effect classification; `unknown` can never exit a hold. */
export const SIDE_EFFECTS = ['none', 'accepted', 'unknown'] as const;
export type SideEffect = (typeof SIDE_EFFECTS)[number];

export const PROVIDER_KINDS = ['codex', 'muse'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

/** Exactly one qualified route per registration; changing it re-qualifies. */
export const ROUTE_KINDS = ['app_server', 'queue'] as const;
export type RouteKind = (typeof ROUTE_KINDS)[number];

/** No route row means `legacy` at epoch 0; cutover is an operator act. */
export const ROUTE_MODES = ['legacy', 'admission_required'] as const;
export type RouteMode = (typeof ROUTE_MODES)[number];

/** Definite no-grant / conflict codes (S1 spec §9.3, verbatim). */
export const DELIVERY_ERROR_CODES = [
  'admission_conflict',
  'in_doubt_hold',
  'stale_epoch',
  'stale_registration_generation',
  'stale_session_generation',
  'lease_expired',
  'binding_mismatch',
  'capability_mismatch',
  'evidence_conflict',
  'receipt_insufficient',
  'registration_revoked',
  'terminal_delivery',
] as const;
export type DeliveryErrorCode = (typeof DELIVERY_ERROR_CODES)[number];

// ------------------------------------------------------------ R3: Binding
/**
 * Immutable, server-safe delivery-owner binding written when
 * admission is granted. It binds both generations and carries only
 * the opaque `accountHomeIdentity`; local home identity and `homeRef`
 * never appear in a server-side binding.
 * It is never retargeted to another node/session/epoch; changing owner
 * means ending the attempt with a proven no-side-effect outcome or
 * holding it `in_doubt` for reconcile/operator disposition.
 */
export interface DeliveryOwnerBinding {
  recipientId: RecipientId;
  messageId: MessageId;
  deliveryId: DeliveryId;
  attemptId: AttemptId;
  attemptNo: number;
  nodeId: NodeId;
  registrationId: RegistrationId;
  registrationGeneration: RegistrationGeneration;
  sessionGeneration: SessionGeneration;
  routeEpoch: number;
  claimLeaseId: ClaimLeaseId;
  commandId: CommandId;
  payloadDigest: PayloadDigest;
  capabilityVersion: number;
  /** Server-safe home identity only; never `homeIdentityLocal`. */
  accountHomeIdentity: AccountHomeIdentity;
}

/**
 * Versioned association between the two distinct digests for one
 * immutable message/delivery/attempt. The server digest binds the
 * stored ciphertext version; the submitted digest binds exact
 * plaintext handed to the provider. Neither may be relabelled as
 * the other, and equality is neither expected nor required.
 */
export interface AttemptDigestBinding {
  schemaVersion: 1;
  recipientId: RecipientId;
  messageId: MessageId;
  deliveryId: DeliveryId;
  attemptId: AttemptId;
  commandId: CommandId;
  serverDeliveryBindingDigest: ServerDeliveryBindingDigest;
  submittedContentDigest: SubmittedContentDigest;
}

/**
 * Static local registration binding: exactly one recipient, one
 * home, one thread. This shape stays on the local machine:
 * `homeRef`/`workspaceRef` are local-only bare references and
 * `homeIdentityLocal` is the local home identity, while
 * `accountHomeIdentity` is the separate server-safe identity that
 * may appear in server evidence. It carries the local
 * `registrationGeneration` only; the server `sessionGeneration` is
 * bound per attempt, not stored as a registration field.
 */
export interface RegistrationBinding {
  schemaVersion: 1;
  registrationId: RegistrationId;
  registrationGeneration: RegistrationGeneration;
  recipientId: RecipientId;
  providerKind: ProviderKind;
  routeKind: RouteKind;
  homeRef: HomeRef;
  homeIdentityLocal: HomeIdentityLocal;
  accountHomeIdentity: AccountHomeIdentity;
  /** Provider thread reference; opaque outside the local machine. */
  providerThreadRef: string;
  workspaceRef: string;
  providerVersionPin: string;
  poolLeaseRequirement: PoolLeaseRequirement;
  enabled: boolean;
  /** Protected reference to a node token, never the token value. */
  nodeTokenRef?: string;
}

/**
 * Minimum receipt/evidence binding. A receipt missing any core field
 * is `receipt_insufficient`; weak milestones (wake, claim, journal,
 * socket write) are not receipts and never become accepted evidence.
 */
export interface ReceiptBinding {
  evidenceId: EvidenceId;
  evidenceKind: EvidenceKind;
  recipientId: RecipientId;
  messageId: MessageId;
  deliveryId: DeliveryId;
  attemptId: AttemptId;
  admissionId: AdmissionId;
  commandId: CommandId;
  nodeId: NodeId;
  registrationId: RegistrationId;
  registrationGeneration: RegistrationGeneration;
  sessionGeneration: SessionGeneration;
  routeEpoch: number;
  providerKind: ProviderKind;
  providerSessionRef: string;
  providerThreadRef: string | null;
  /** Server-safe home identity only; never `homeIdentityLocal`. */
  accountHomeIdentity: AccountHomeIdentity;
  payloadDigest: PayloadDigest;
  /** Producer observation time; server receipt time is separate. */
  observedAt: string | null;
  outcomeDetailCode: string;
  sideEffect: SideEffect;
}

// -------------------------------------------------------------- R4: Actor
export const ACTOR_KINDS = ['node', 'agent', 'operator', 'observer', 'owner'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const DELIVERY_ACTIONS = [
  'request_admission',
  'submit_evidence',
  'ack',
  'reconcile',
  'redeliver',
  'revoke_registration',
  'read_delivery',
  'read_holds',
] as const;
export type DeliveryAction = (typeof DELIVERY_ACTIONS)[number];

/**
 * Attestation capability matrix as data (S1 spec §5.3/§9.1). A node
 * attests only for its own registrations and never ACKs for an agent;
 * an agent never grants itself admission; observers read redacted
 * projections only. This table decides nothing by itself — the server
 * slice enforces it; keeping it here stops slices inventing variants.
 */
export const ACTOR_CAPABILITIES: Readonly<
  Record<DeliveryAction, readonly ActorKind[]>
> = {
  request_admission: ['node'],
  submit_evidence: ['node'],
  ack: ['agent'],
  reconcile: ['operator'],
  redeliver: ['operator', 'owner'],
  revoke_registration: ['operator'],
  read_delivery: ['agent', 'operator', 'observer', 'owner'],
  read_holds: ['operator', 'observer', 'owner'],
};

/** Pure lookup over the matrix above; not an authorization decision. */
export function actorMayPerform(actor: ActorKind, action: DeliveryAction): boolean {
  return ACTOR_CAPABILITIES[action].includes(actor);
}

/**
 * Legacy field names used by the parallel slices, mapped to canonical.
 * Kept as data so integration code translates explicitly instead of
 * silently treating two names for different leases as one field.
 */
export const LEGACY_FIELD_ALIASES = {
  recipientAgentId: 'recipientId',
  homeBareName: 'homeRef',
  threadId: 'providerThreadRef',
  provider: 'providerKind',
} as const;

/**
 * Field names that must never be treated as aliases, because each
 * one conflates two different things (C1): `registrationGeneration`
 * vs `sessionGeneration`, `homeIdentityLocal` vs
 * `accountHomeIdentity`, the ambiguous bare `generation` /
 * `homeIdentity`, and the overloaded bare `leaseId` (claim lease vs
 * Pool lease). Integration code must name the exact field it means.
 */
export const NON_ALIAS_FIELD_NAMES = [
  'registrationGeneration',
  'sessionGeneration',
  'generation',
  'homeIdentityLocal',
  'accountHomeIdentity',
  'homeIdentity',
  'leaseId',
] as const;
