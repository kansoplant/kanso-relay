/**
 * Decision-card contract + API client (decision-card plan v0.1,
 * spec M9 §4.8). Separate from lib/api.ts (ES-21 baseline file):
 * this module owns the wire shapes, defensive parsing of the
 * canonical data parts, stable error-code mapping and the two
 * write calls. It never infers authority — `can_resolve` comes
 * from the server DTO and the server re-checks every write.
 *
 * Wire contract (backend):
 *   data {kind:'decision_request', schema_version:1, decision_id,
 *     question, context?, options:[{id,label,description?}],
 *     deciders:[{kind,id,display_name?}], expires_at,
 *     correlation_id?}
 *   data {kind:'decision_response', schema_version:1, decision_id,
 *     option_id, resolved_by, resolved_at}
 *   message DTO decision?: {decision_id, status, can_resolve,
 *     selected_option_id?, resolved_by?, resolved_at?, expires_at}
 *   POST /threads/:threadId/decisions/:decisionId/resolve (agent/viewer)
 *   POST /human/threads/:threadId/decisions/:decisionId/resolve (human)
 *     {option_id, idempotency_key}
 *   POST /threads/:threadId/decisions/:decisionId/cancel (agent/viewer)
 *   POST /human/threads/:threadId/decisions/:decisionId/cancel (human)
 */
import type { MessagePart, ViewerMessageDto } from '@kanso-relay/shared';
import { ApiError } from './api';

export type DecisionStatus =
  | 'pending' | 'resolved' | 'expired' | 'cancelled';

export interface DecisionOption {
  id: string;
  label: string;
  description?: string;
}

export interface DecisionPrincipal {
  kind: string;
  id: string;
  displayName?: string;
}

export interface DecisionRequest {
  decisionId: string;
  question: string;
  context?: string;
  options: DecisionOption[];
  deciders: DecisionPrincipal[];
  expiresAt: string;
  correlationId?: string;
}

export interface DecisionResponseData {
  decisionId: string;
  optionId: string;
  resolvedByLabel?: string;
  resolvedAt?: string;
}

/** Server projection on the request message; authority source. */
export interface DecisionStateDto {
  decisionId: string;
  status: DecisionStatus;
  canResolve: boolean;
  /** Not in the v0.1 contract; honoured only if server sends it. */
  canCancel: boolean;
  selectedOptionId?: string;
  resolvedByLabel?: string;
  resolvedAt?: string;
  expiresAt?: string;
}

export type DecisionMessageDto = ViewerMessageDto & {
  decision?: unknown;
};

/** One credential's request fn (Bearer viewer or cookie human). */
export type DecisionRequester = <T>(
  path: string, init: RequestInit,
) => Promise<T>;

export type ResolveDecisionFn = (
  threadId: string, decisionId: string,
  optionId: string, idempotencyKey: string,
) => Promise<unknown>;
export type CancelDecisionFn = (
  threadId: string, decisionId: string,
) => Promise<unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
    && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim()
    ? value : undefined;
}

function validDate(value: unknown): string | undefined {
  const raw = text(value);
  return raw && !Number.isNaN(new Date(raw).getTime())
    ? raw : undefined;
}

/** Label for a principal in any of the shapes the server may send. */
export function principalLabel(value: unknown): string | undefined {
  if (typeof value === 'string') return text(value);
  if (!isRecord(value)) return undefined;
  return text(value.display_name) ?? text(value.displayName)
    ?? text(value.name) ?? text(value.handle) ?? text(value.id);
}

function parsePrincipal(value: unknown): DecisionPrincipal | null {
  if (!isRecord(value)) return null;
  const id = text(value.id);
  if (!id) return null;
  return {
    kind: text(value.kind) ?? 'principal',
    id,
    displayName: principalLabel(value),
  };
}

/**
 * Parse a decision_request data part. Returns null for anything
 * unsupported/malformed (wrong schema_version, >8 options,
 * duplicate option ids, missing expiry…): the caller then shows
 * the canonical fallback text, never raw JSON.
 */
export function parseDecisionRequest(
  data: unknown,
): DecisionRequest | null {
  if (!isRecord(data) || data.kind !== 'decision_request'
    || data.schema_version !== 1) return null;
  const decisionId = text(data.decision_id);
  const question = text(data.question);
  const expiresAt = validDate(data.expires_at);
  if (!decisionId || !question || !expiresAt) return null;
  if (!Array.isArray(data.options)
    || data.options.length < 2 || data.options.length > 8) {
    return null;
  }
  const options: DecisionOption[] = [];
  const seen = new Set<string>();
  for (const raw of data.options) {
    if (!isRecord(raw)) return null;
    const id = text(raw.id);
    const label = text(raw.label);
    if (!id || !label || seen.has(id)) return null;
    seen.add(id);
    options.push({ id, label, description: text(raw.description) });
  }
  const deciders = Array.isArray(data.deciders)
    ? data.deciders.map(parsePrincipal)
      .filter((p): p is DecisionPrincipal => p !== null)
    : [];
  return {
    decisionId, question, options, deciders, expiresAt,
    context: text(data.context),
    correlationId: text(data.correlation_id),
  };
}

export function parseDecisionResponse(
  data: unknown,
): DecisionResponseData | null {
  if (!isRecord(data) || data.kind !== 'decision_response'
    || data.schema_version !== 1) return null;
  const decisionId = text(data.decision_id);
  const optionId = text(data.option_id);
  if (!decisionId || !optionId) return null;
  return {
    decisionId, optionId,
    resolvedByLabel: principalLabel(data.resolved_by),
    resolvedAt: validDate(data.resolved_at),
  };
}

const STATUSES: readonly string[] = [
  'pending', 'resolved', 'expired', 'cancelled',
];

/** Parse the message DTO `decision` projection, if present. */
export function parseDecisionState(
  value: unknown,
): DecisionStateDto | null {
  if (!isRecord(value)) return null;
  const decisionId = text(value.decision_id);
  const status = text(value.status);
  if (!decisionId || !status || !STATUSES.includes(status)) {
    return null;
  }
  return {
    decisionId,
    status: status as DecisionStatus,
    canResolve: value.can_resolve === true,
    canCancel: value.can_cancel === true,
    selectedOptionId: text(value.selected_option_id),
    resolvedByLabel: principalLabel(value.resolved_by),
    resolvedAt: validDate(value.resolved_at),
    expiresAt: validDate(value.expires_at),
  };
}

/**
 * What one message renders as. A valid card suppresses the
 * message's text parts (the canonical fallback for clients that
 * cannot draw the card) so question/options never appear twice;
 * an invalid/unsupported card keeps the fallback text. More
 * than one decision_request in a message is a contract breach:
 * no card, fallback text only. Free-text messages are untouched.
 */
export interface MessageDecisionView {
  request: DecisionRequest | null;
  response: DecisionResponseData | null;
  state: DecisionStateDto | null;
  suppressText: boolean;
}

export function messageDecisionView(
  message: DecisionMessageDto,
): MessageDecisionView {
  const dataParts = message.parts.filter(
    (part): part is Extract<MessagePart, { type: 'data' }> =>
      part.type === 'data');
  const requests = dataParts
    .map((part) => parseDecisionRequest(part.data))
    .filter((r): r is DecisionRequest => r !== null);
  const requestKinds = dataParts.filter((part) =>
    isRecord(part.data) && part.data.kind === 'decision_request');
  const response = dataParts
    .map((part) => parseDecisionResponse(part.data))
    .find((r): r is DecisionResponseData => r !== null) ?? null;
  const request = requests.length === 1
    && requestKinds.length === 1 ? requests[0] : null;
  const parsedState = parseDecisionState(message.decision);
  const state = request && parsedState
    && parsedState.decisionId === request.decisionId
    ? parsedState : null;
  return {
    request, response, state,
    suppressText: request !== null || response !== null,
  };
}

/** Stable decision_* code from an API failure, when present. */
export function decisionErrorCode(err: unknown): string | null {
  if (err instanceof ApiError) {
    const code = err.code as string;
    if (code.startsWith('decision_')) return code;
    const detail = err.details?.code ?? err.details?.decisionCode;
    if (typeof detail === 'string'
      && detail.startsWith('decision_')) return detail;
  }
  if (isRecord(err) && typeof err.code === 'string'
    && err.code.startsWith('decision_')) return err.code;
  return null;
}

export function decisionErrorStatus(err: unknown): number | null {
  return err instanceof ApiError ? err.status : null;
}

function decisionPath(
  threadId: string, decisionId: string, prefix = '',
): string {
  return `${prefix}/threads/${encodeURIComponent(threadId)}`
    + `/decisions/${encodeURIComponent(decisionId)}`;
}

export function resolveDecisionWith(
  request: DecisionRequester, prefix = '',
): ResolveDecisionFn {
  return (threadId, decisionId, optionId, idempotencyKey) =>
    request(`${decisionPath(threadId, decisionId, prefix)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({
        option_id: optionId, idempotency_key: idempotencyKey,
      }),
    });
}

export function cancelDecisionWith(
  request: DecisionRequester, prefix = '',
): CancelDecisionFn {
  return (threadId, decisionId) =>
    request(`${decisionPath(threadId, decisionId, prefix)}/cancel`, {
      method: 'POST', body: JSON.stringify({}),
    });
}

/**
 * Best-effort read of a resolve/cancel response body: the
 * contract fixes the request, not the response envelope, so
 * accept the state DTO bare, nested under `decision`, or as a
 * decision_response data shape. Null = rely on the refetch.
 */
export function parseDecisionResult(
  value: unknown, decisionId: string,
): DecisionStateDto | null {
  const direct = parseDecisionState(value);
  if (direct?.decisionId === decisionId) return direct;
  if (isRecord(value)) {
    const nested = parseDecisionState(value.decision);
    if (nested?.decisionId === decisionId) return nested;
    const response = parseDecisionResponse(
      isRecord(value.data) ? value.data : value);
    if (response?.decisionId === decisionId) {
      return {
        decisionId, status: 'resolved', canResolve: false,
        canCancel: false, selectedOptionId: response.optionId,
        resolvedByLabel: response.resolvedByLabel,
        resolvedAt: response.resolvedAt,
      };
    }
    if (text(value.status) === 'cancelled'
      || text(value.status) === 'expired') {
      return {
        decisionId, status: value.status as DecisionStatus,
        canResolve: false, canCancel: false,
      };
    }
  }
  return null;
}

export type DecisionFailure =
  | { kind: 'terminal'; status: DecisionStatus }
  | { kind: 'forbidden' }
  | { kind: 'error'; message: string; retryable: boolean };

/** Map a write failure to the card outcome (stable codes only). */
export function decisionFailure(
  err: unknown, cancelling: boolean,
): DecisionFailure {
  const code = decisionErrorCode(err);
  const terminal: Partial<Record<string, DecisionStatus>> = {
    decision_already_resolved: 'resolved',
    decision_expired: 'expired',
    decision_cancelled: 'cancelled',
  };
  if (code && terminal[code]) {
    return { kind: 'terminal', status: terminal[code] };
  }
  if (code === 'decision_forbidden'
    || decisionErrorStatus(err) === 403) return { kind: 'forbidden' };
  const message = code === 'decision_not_found'
    ? 'Thẻ quyết định này không còn khả dụng.'
    : code === 'decision_idempotency_conflict'
      ? 'Lựa chọn đã được ghi nhận với nội dung khác. '
        + 'Hãy tải lại hội thoại để xem kết quả.'
      : code === 'decision_option_invalid'
        ? 'Phương án này không thuộc thẻ quyết định.'
        : cancelling
          ? 'Chưa hủy được thẻ. Kiểm tra kết nối rồi thử lại.'
          : 'Chưa gửi được lựa chọn. Kiểm tra kết nối rồi thử lại.';
  return {
    kind: 'error', message,
    retryable: code !== 'decision_not_found'
      && code !== 'decision_idempotency_conflict'
      && code !== 'decision_option_invalid',
  };
}

/** Why the option buttons are disabled, when they are. */
export function decisionUnauthorizedReason(args: {
  decidable: boolean; canResolve: boolean; forbidden: boolean;
  hasResolver: boolean; hasState: boolean;
}): string | undefined {
  if (!args.decidable || args.canResolve) return undefined;
  if (args.forbidden) return 'Bạn không còn quyền quyết định thẻ này.';
  if (!args.hasResolver) {
    return 'Phiên này chỉ xem được thẻ, không chọn được.';
  }
  if (!args.hasState) {
    return 'Chưa xác nhận được quyền chọn của bạn trên thẻ này.';
  }
  return 'Bạn không thuộc nhóm được quyết định của thẻ này.';
}
