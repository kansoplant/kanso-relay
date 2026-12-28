/**
 * Decision card validation (spec M9 §4.8), separate from the contract
 * types in `decision-card.ts` and from the envelope validator, which
 * is already at its line ceiling. This is the one validation used by
 * every ingress path (REST, MCP, human chat, import/adapter sends all
 * funnel through the canonical envelope gate), so the paths cannot
 * drift: a client `decision_response` is forbidden here, once.
 */
import {
  DECISION_LIMITS,
  DECISION_MAX_EXPIRY_DAYS,
  DecisionCardError,
  DecisionErrorCode,
  DecisionOption,
  DecisionPrincipalRef,
  DecisionRequestData,
  DecisionResponseData,
} from './decision-card';
import { isRecord, UUID_RE } from './message-envelope-validation';
import type { MessagePart } from './message-envelope.types';

function fail(code: DecisionErrorCode, message: string): never {
  throw new DecisionCardError(code, message);
}

function invalid(message: string): never {
  return fail('decision_validation_failed', message);
}

function charLength(value: string): number {
  return Array.from(value).length;
}

function exactKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  what: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) invalid(`${what} has unknown field ${key}`);
  }
}

function requiredText(
  value: unknown,
  field: string,
  maxChars: number,
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalid(`${field} must be a non-empty string`);
  }
  if (charLength(value as string) > maxChars) {
    invalid(`${field} exceeds ${maxChars} characters`);
  }
  return value as string;
}

function optionalText(
  value: unknown,
  field: string,
  maxChars: number,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || charLength(value) > maxChars) {
    invalid(`${field} must be a string of at most ${maxChars} characters`);
  }
  return value;
}

function schemaVersion(raw: Record<string, unknown>): void {
  if (raw.schema_version !== 1) {
    fail(
      'decision_schema_unsupported',
      `decision schema_version ${JSON.stringify(raw.schema_version)} is not supported`,
    );
  }
}

function decisionId(raw: Record<string, unknown>): string {
  if (typeof raw.decision_id !== 'string' || !UUID_RE.test(raw.decision_id)) {
    invalid('decision_id must be a UUID');
  }
  return (raw.decision_id as string).toLowerCase();
}

const OPTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function validateOption(raw: unknown, index: number): DecisionOption {
  if (!isRecord(raw)) invalid(`options[${index}] must be an object`);
  exactKeys(raw, ['id', 'label', 'description'], `options[${index}]`);
  if (typeof raw.id !== 'string' || !OPTION_ID_RE.test(raw.id)) {
    invalid(`options[${index}].id is invalid`);
  }
  const option: DecisionOption = {
    id: raw.id,
    label: requiredText(
      raw.label,
      `options[${index}].label`,
      DECISION_LIMITS.maxOptionLabelChars,
    ),
  };
  const description = optionalText(
    raw.description,
    `options[${index}].description`,
    DECISION_LIMITS.maxOptionDescriptionChars,
  );
  if (description !== undefined) option.description = description;
  return option;
}

function validatePrincipal(
  raw: unknown,
  field: string,
): DecisionPrincipalRef {
  if (!isRecord(raw)) invalid(`${field} must be an object`);
  exactKeys(raw, ['kind', 'id', 'display_name'], field);
  if (raw.kind !== 'human' && raw.kind !== 'agent') {
    invalid(`${field}.kind must be human or agent`);
  }
  if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 255) {
    invalid(`${field}.id is invalid`);
  }
  if (raw.kind === 'agent' && !UUID_RE.test(raw.id)) {
    invalid(`${field}.id must be an agent UUID`);
  }
  const principal: DecisionPrincipalRef = {
    kind: raw.kind,
    id: raw.kind === 'agent' ? raw.id.toLowerCase() : raw.id,
  };
  const displayName = optionalText(
    raw.display_name,
    `${field}.display_name`,
    DECISION_LIMITS.maxDisplayNameChars,
  );
  if (displayName !== undefined) principal.display_name = displayName;
  return principal;
}

function parseTimestamp(value: unknown, field: string): Date {
  if (typeof value !== 'string') invalid(`${field} is required`);
  const parsed = new Date(value as string);
  if (Number.isNaN(parsed.getTime())) {
    invalid(`${field} must be an ISO 8601 timestamp`);
  }
  return parsed;
}

/**
 * Validate and normalise one `decision_request` data payload.
 * `createdAt` is the server-stamped envelope time: `expires_at` must
 * be after it and at most 30 days later, which is always inside the
 * 90-day artifact-retention horizon (plan storage gate).
 */
export function validateDecisionRequestData(
  raw: unknown,
  createdAt: Date,
): DecisionRequestData {
  if (!isRecord(raw)) invalid('decision_request must be an object');
  exactKeys(
    raw,
    [
      'kind', 'schema_version', 'decision_id', 'question', 'context',
      'options', 'deciders', 'expires_at', 'correlation_id',
    ],
    'decision_request',
  );
  schemaVersion(raw);
  if (
    !Array.isArray(raw.options) ||
    raw.options.length < DECISION_LIMITS.minOptions ||
    raw.options.length > DECISION_LIMITS.maxOptions
  ) {
    invalid(
      `options must contain ${DECISION_LIMITS.minOptions}-${DECISION_LIMITS.maxOptions} entries`,
    );
  }
  const options = raw.options.map(validateOption);
  const optionIds = new Set<string>();
  for (const option of options) {
    if (optionIds.has(option.id)) invalid(`duplicate option id ${option.id}`);
    optionIds.add(option.id);
  }
  if (
    !Array.isArray(raw.deciders) ||
    raw.deciders.length < DECISION_LIMITS.minDeciders ||
    raw.deciders.length > DECISION_LIMITS.maxDeciders
  ) {
    invalid(
      `deciders must contain ${DECISION_LIMITS.minDeciders}-${DECISION_LIMITS.maxDeciders} entries`,
    );
  }
  const deciders = raw.deciders.map((entry, index) =>
    validatePrincipal(entry, `deciders[${index}]`),
  );
  const deciderKeys = new Set<string>();
  for (const decider of deciders) {
    const key = `${decider.kind}:${decider.id}`;
    if (deciderKeys.has(key)) invalid(`duplicate decider ${key}`);
    deciderKeys.add(key);
  }
  const expiresAt = parseTimestamp(raw.expires_at, 'expires_at');
  const maxExpiry =
    createdAt.getTime() + DECISION_MAX_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
  if (expiresAt.getTime() <= createdAt.getTime()) {
    invalid('expires_at must be in the future');
  }
  if (expiresAt.getTime() > maxExpiry) {
    invalid(
      `expires_at must be at most ${DECISION_MAX_EXPIRY_DAYS} days after creation`,
    );
  }
  const request: DecisionRequestData = {
    kind: 'decision_request',
    schema_version: 1,
    decision_id: decisionId(raw),
    question: requiredText(
      raw.question,
      'question',
      DECISION_LIMITS.maxQuestionChars,
    ),
    options,
    deciders,
    expires_at: expiresAt.toISOString(),
  };
  const context = optionalText(
    raw.context,
    'context',
    DECISION_LIMITS.maxContextChars,
  );
  if (context !== undefined) request.context = context;
  const correlationId = optionalText(
    raw.correlation_id,
    'correlation_id',
    DECISION_LIMITS.maxCorrelationIdChars,
  );
  if (correlationId !== undefined) {
    if (correlationId.length === 0) invalid('correlation_id must not be empty');
    request.correlation_id = correlationId;
  }
  return request;
}

/** Validate a stored/server-created `decision_response` payload. */
export function validateDecisionResponseData(
  raw: unknown,
): DecisionResponseData {
  if (!isRecord(raw)) invalid('decision_response must be an object');
  exactKeys(
    raw,
    [
      'kind', 'schema_version', 'decision_id', 'option_id',
      'resolved_by', 'resolved_at', 'correlation_id',
    ],
    'decision_response',
  );
  schemaVersion(raw);
  if (typeof raw.option_id !== 'string' || !OPTION_ID_RE.test(raw.option_id)) {
    invalid('option_id is invalid');
  }
  const response: DecisionResponseData = {
    kind: 'decision_response',
    schema_version: 1,
    decision_id: decisionId(raw),
    option_id: raw.option_id,
    resolved_by: validatePrincipal(raw.resolved_by, 'resolved_by'),
    resolved_at: parseTimestamp(raw.resolved_at, 'resolved_at').toISOString(),
  };
  const correlationId = optionalText(
    raw.correlation_id,
    'correlation_id',
    DECISION_LIMITS.maxCorrelationIdChars,
  );
  if (correlationId !== undefined) response.correlation_id = correlationId;
  return response;
}

export interface DecisionParts {
  request?: DecisionRequestData;
  response?: DecisionResponseData;
}

function dataKind(part: MessagePart): string | null {
  if (part.type !== 'data' || !isRecord(part.data)) return null;
  return typeof part.data.kind === 'string' ? part.data.kind : null;
}

/**
 * Canonical gate for decision parts inside one envelope. Mutates the
 * (already cloned) parts to their normalised form and returns the
 * extracted card, if any.
 *
 * - At most one `decision_request`, never mixed with a response.
 * - A client `decision_response` is always forbidden; only stored
 *   server-created envelopes may carry one (`allowResponse`, used by
 *   the stored-content decoder and claim projection, never by send).
 * - A card message must carry a canonical text fallback part so
 *   clients that cannot render the card still show question/options
 *   as text, never raw JSON.
 * Other data kinds (including legacy experiments) pass untouched and
 * never become cards or official answers.
 */
export function validateDecisionParts(
  parts: MessagePart[],
  createdAt: Date,
  options: { allowResponse?: boolean } = {},
): DecisionParts {
  const found: DecisionParts = {};
  for (const part of parts) {
    const kind = dataKind(part);
    if (kind !== 'decision_request' && kind !== 'decision_response') {
      continue;
    }
    if (kind === 'decision_response' && !options.allowResponse) {
      fail(
        'decision_response_forbidden',
        'decision_response may only be created by the resolve service',
      );
    }
    if (found.request || found.response) {
      invalid('a message may contain at most one decision card part');
    }
    if (part.type !== 'data') continue;
    if (kind === 'decision_request') {
      found.request = validateDecisionRequestData(part.data, createdAt);
      part.data = found.request as unknown as typeof part.data;
    } else {
      found.response = validateDecisionResponseData(part.data);
      part.data = found.response as unknown as typeof part.data;
    }
  }
  if (
    (found.request || found.response) &&
    !parts.some((part) => part.type === 'text' && part.text.trim().length > 0)
  ) {
    invalid('a decision card message must carry a text fallback part');
  }
  return found;
}

/** Extract the card from already-validated stored parts, if present. */
export function decisionPartsOf(parts: MessagePart[]): DecisionParts {
  const found: DecisionParts = {};
  for (const part of parts) {
    const kind = dataKind(part);
    if (part.type !== 'data') continue;
    if (kind === 'decision_request') {
      found.request = part.data as unknown as DecisionRequestData;
    } else if (kind === 'decision_response') {
      found.response = part.data as unknown as DecisionResponseData;
    }
  }
  return found;
}
