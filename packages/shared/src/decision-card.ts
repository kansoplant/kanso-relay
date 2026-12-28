/**
 * Decision card contract (spec M9 §4.8, plan decision-card v0.1).
 *
 * The card content lives only inside the encrypted canonical message
 * as a `data` part; this module is the shared shape, limits and
 * stable error codes. Validation lives in
 * `decision-card-validation.ts` so neither file crowds the other.
 * Wire fields inside the data part are snake_case (the canonical
 * data-part convention fixed for the UI contract); the message DTO
 * projection (`decision`) is snake_case too, by the same contract.
 */
import { MessageEnvelopeError } from './message-envelope-validation';

export const DECISION_SCHEMA_VERSION = 1;

/** Owner chốt 2026-12-28: artifacts kept 90 days, retry window 7 days. */
export const DECISION_ARTIFACT_RETENTION_DAYS = 90;
export const DECISION_RETRY_WINDOW_DAYS = 7;
export const DECISION_MAX_EXPIRY_DAYS = 30;

export const DECISION_LIMITS = {
  maxQuestionChars: 2000,
  maxContextChars: 4000,
  minOptions: 2,
  maxOptions: 8,
  maxOptionIdChars: 64,
  maxOptionLabelChars: 120,
  maxOptionDescriptionChars: 500,
  minDeciders: 1,
  maxDeciders: 16,
  maxDisplayNameChars: 128,
  maxCorrelationIdChars: 128,
  maxIdempotencyKeyChars: 128,
} as const;

/** Stable error codes (spec §4.8); never localised, never renamed. */
export const DECISION_ERROR_CODES = [
  'decision_not_found',
  'decision_forbidden',
  'decision_already_resolved',
  'decision_expired',
  'decision_cancelled',
  'decision_option_invalid',
  'decision_idempotency_conflict',
  'decision_response_forbidden',
  'decision_schema_unsupported',
  'decision_validation_failed',
] as const;
export type DecisionErrorCode = (typeof DECISION_ERROR_CODES)[number];

/**
 * Validation failure carrying a stable decision error code. Extends
 * the envelope error so existing canonical-input handling keeps one
 * catch point; the API layer maps `decision_*` codes to the stable
 * error body instead of the generic validation shape.
 */
export class DecisionCardError extends MessageEnvelopeError {
  declare readonly code: DecisionErrorCode;

  constructor(code: DecisionErrorCode, message: string) {
    super(code, message);
    this.name = 'DecisionCardError';
  }
}

export type DecisionPrincipalKind = 'human' | 'agent';

export interface DecisionPrincipalRef {
  kind: DecisionPrincipalKind;
  /** Agent UUID for agents; identity user id for humans. */
  id: string;
  display_name?: string;
}

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
}

export interface DecisionRequestData {
  kind: 'decision_request';
  schema_version: 1;
  decision_id: string;
  question: string;
  context?: string;
  options: DecisionOption[];
  deciders: DecisionPrincipalRef[];
  /** ISO 8601 UTC, normalised to millisecond `Z` form. */
  expires_at: string;
  correlation_id?: string;
}

/**
 * Official answer. Only the server resolve service may create this
 * part; client-submitted copies are rejected at the canonical gate
 * with `decision_response_forbidden` on every ingress path.
 */
export interface DecisionResponseData {
  kind: 'decision_response';
  schema_version: 1;
  decision_id: string;
  option_id: string;
  resolved_by: DecisionPrincipalRef;
  resolved_at: string;
  correlation_id?: string;
}

export type DecisionStatus =
  | 'pending'
  | 'resolved'
  | 'expired'
  | 'cancelled';
export type DecisionTerminalStatus = Exclude<DecisionStatus, 'pending'>;

/**
 * Server-computed decision state on the message DTO (UI contract).
 * `can_resolve` is computed for the viewer (decider + current thread
 * access + pending + unexpired); the client never derives it from
 * raw card data. Selected option / resolver come from the encrypted
 * response message, never from a plaintext state column.
 */
export interface MessageDecisionDto {
  decision_id: string;
  status: DecisionStatus;
  can_resolve: boolean;
  can_cancel: boolean;
  selected_option_id?: string;
  resolved_by?: DecisionPrincipalRef;
  resolved_at?: string;
  expires_at: string;
}

/** POST .../decisions/:decisionId/resolve body. */
export interface ResolveDecisionRequest {
  option_id: string;
  idempotency_key: string;
}

/** POST .../decisions/:decisionId/cancel body. */
export interface CancelDecisionRequest {
  idempotency_key?: string;
}

export interface ResolveDecisionResponse {
  decision_id: string;
  thread_id: string;
  status: 'resolved';
  option_id: string;
  resolved_by: DecisionPrincipalRef;
  resolved_at: string;
  response_message_id: string;
  /** True when an idempotent retry returned the original result. */
  duplicate: boolean;
}

export interface CancelDecisionResponse {
  decision_id: string;
  thread_id: string;
  status: 'cancelled';
  cancelled_at: string;
  duplicate: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Artifact guarantee horizon: the later of creation + 90 days and
 * max(expires_at, terminal_at) + 7 days. Transport TTL must never
 * delete the request/response messages, full state or idempotency
 * record before this instant; the tombstone outlives it forever.
 */
export function decisionArtifactGuaranteeUntil(
  createdAt: Date,
  expiresAt: Date,
  terminalAt?: Date | null,
): Date {
  const byCreation =
    createdAt.getTime() + DECISION_ARTIFACT_RETENTION_DAYS * DAY_MS;
  const anchor = Math.max(
    expiresAt.getTime(),
    terminalAt ? terminalAt.getTime() : 0,
  );
  const byRetry = anchor + DECISION_RETRY_WINDOW_DAYS * DAY_MS;
  return new Date(Math.max(byCreation, byRetry));
}

/**
 * End of the idempotent-retry window: max(expires_at, terminal_at)
 * + 7 days. A retry at or before this instant may return the
 * original result; after it, every resolve is refused with the
 * terminal-status code and the original result is never replayed.
 */
export function decisionRetryWindowEnd(
  expiresAt: Date,
  terminalAt: Date,
): Date {
  return new Date(
    Math.max(expiresAt.getTime(), terminalAt.getTime()) +
      DECISION_RETRY_WINDOW_DAYS * DAY_MS,
  );
}

/** Terminal status -> stable resolve/cancel error code. */
export function decisionTerminalErrorCode(
  status: DecisionTerminalStatus,
): DecisionErrorCode {
  if (status === 'resolved') return 'decision_already_resolved';
  if (status === 'expired') return 'decision_expired';
  return 'decision_cancelled';
}
