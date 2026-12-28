/**
 * Decision-card state machine (ES-22: hook thinks). Owns
 * sending/error/retry + idempotency key (reused on retry of
 * the same option). Authority comes only from the server DTO.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  decisionErrorStatus, decisionFailure,
  decisionUnauthorizedReason, parseDecisionResult,
  type CancelDecisionFn, type DecisionRequest,
  type DecisionStateDto, type ResolveDecisionFn,
} from '@/lib/decision-api';

export type DecisionPhase = 'pending' | 'sending' | 'resolved'
  | 'expired' | 'cancelled' | 'error';

export interface DecisionCardView {
  request: DecisionRequest; phase: DecisionPhase; expiresAt: string;
  selectedOptionId?: string; resolvedByLabel?: string;
  resolvedAt?: string; pendingOptionId?: string; cancelling: boolean;
  canResolve: boolean; canCancel: boolean;
  unauthorizedReason?: string; errorMessage?: string; retryable: boolean;
}

interface Local {
  phase: DecisionPhase; selectedOptionId?: string;
  resolvedByLabel?: string; resolvedAt?: string;
  pendingOptionId?: string; cancelling: boolean;
  errorMessage?: string; retryable: boolean; forbidden: boolean;
}

const TERMINAL: readonly DecisionPhase[] = [
  'resolved', 'expired', 'cancelled',
];

function fromServer(state: DecisionStateDto | null): Local {
  return {
    phase: state?.status ?? 'pending',
    selectedOptionId: state?.selectedOptionId,
    resolvedByLabel: state?.resolvedByLabel,
    resolvedAt: state?.resolvedAt,
    cancelling: false, retryable: false, forbidden: false,
  };
}

function newIdempotencyKey(): string {
  return typeof crypto !== 'undefined'
    && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `decision-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function useDecisionCard(opts: {
  threadId: string; request: DecisionRequest;
  state: DecisionStateDto | null; resolve?: ResolveDecisionFn;
  cancel?: CancelDecisionFn; onChanged?: () => void;
  onAccessLost?: (err: unknown) => void;
}) {
  const { threadId, request, state } = opts;
  const [local, setLocal] = useState<Local>(() => fromServer(state));
  const attemptRef = useRef<{ optionId: string; key: string } | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const callbacksRef = useRef(opts);
  callbacksRef.current = opts;
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const serverKey = state
    ? `${state.status}:${state.selectedOptionId ?? ''}`
      + `:${state.canResolve}:${state.canCancel}` : 'none';
  const seenServerRef = useRef(serverKey);
  useEffect(() => {
    if (seenServerRef.current === serverKey) return;
    seenServerRef.current = serverKey;
    if (inFlightRef.current) return;
    setLocal((prev) => ((prev.phase === 'error'
      || TERMINAL.includes(prev.phase))
      && state?.status === 'pending' ? prev : fromServer(state)));
    if (state && TERMINAL.includes(state.status)) {
      attemptRef.current = null;
    }
  }, [serverKey, state]);

  const fail = useCallback((err: unknown, cancelling: boolean) => {
    if (decisionErrorStatus(err) === 401) {
      callbacksRef.current.onAccessLost?.(err);
    }
    const failure = decisionFailure(err, cancelling);
    if (failure.kind === 'terminal') {
      attemptRef.current = null;
      setLocal((prev) => ({
        ...prev, phase: failure.status, cancelling: false,
        pendingOptionId: undefined, errorMessage: undefined,
        retryable: false,
      }));
      callbacksRef.current.onChanged?.();
    } else if (failure.kind === 'forbidden') {
      setLocal((prev) => ({
        ...prev, phase: 'pending', cancelling: false,
        pendingOptionId: undefined, errorMessage: undefined,
        retryable: false, forbidden: true,
      }));
      callbacksRef.current.onChanged?.();
    } else {
      setLocal((prev) => ({
        ...prev, phase: 'error', cancelling,
        errorMessage: failure.message, retryable: failure.retryable,
      }));
    }
  }, []);

  const choose = useCallback((optionId: string) => {
    const { resolve, onChanged } = callbacksRef.current;
    if (!resolve || inFlightRef.current
      || TERMINAL.includes(local.phase)) return;
    const attempt = attemptRef.current?.optionId === optionId
      ? attemptRef.current
      : { optionId, key: newIdempotencyKey() };
    attemptRef.current = attempt;
    inFlightRef.current = true;
    setLocal((prev) => ({
      ...prev, phase: 'sending', pendingOptionId: optionId,
      cancelling: false, errorMessage: undefined, retryable: false,
    }));
    resolve(threadId, request.decisionId, optionId, attempt.key)
      .then((result) => {
        if (!mountedRef.current) return;
        const parsed = parseDecisionResult(result, request.decisionId);
        attemptRef.current = null;
        setLocal({
          phase: 'resolved', cancelling: false, retryable: false,
          forbidden: false,
          selectedOptionId: parsed?.selectedOptionId ?? optionId,
          resolvedByLabel: parsed?.resolvedByLabel,
          resolvedAt: parsed?.resolvedAt,
        });
        onChanged?.();
      })
      .catch((err: unknown) => {
        if (mountedRef.current) fail(err, false);
      }).finally(() => { inFlightRef.current = false; });
  }, [fail, local.phase, request.decisionId, threadId]);

  const cancel = useCallback(() => {
    const { cancel: cancelFn, onChanged } = callbacksRef.current;
    if (!cancelFn || inFlightRef.current
      || TERMINAL.includes(local.phase)) return;
    inFlightRef.current = true;
    setLocal((prev) => ({
      ...prev, phase: 'sending', cancelling: true,
      pendingOptionId: undefined, errorMessage: undefined,
      retryable: false,
    }));
    cancelFn(threadId, request.decisionId)
      .then(() => {
        if (!mountedRef.current) return;
        attemptRef.current = null;
        setLocal({
          phase: 'cancelled', cancelling: false,
          retryable: false, forbidden: false,
        });
        onChanged?.();
      })
      .catch((err: unknown) => {
        if (mountedRef.current) fail(err, true);
      }).finally(() => { inFlightRef.current = false; });
  }, [fail, local.phase, request.decisionId, threadId]);

  const retry = useCallback(() => {
    if (local.cancelling) cancel();
    else if (local.pendingOptionId) choose(local.pendingOptionId);
  }, [cancel, choose, local.cancelling, local.pendingOptionId]);

  const decidable = local.phase === 'pending' || local.phase === 'error';
  const canResolve = decidable && !local.forbidden
    && state?.canResolve === true && typeof opts.resolve === 'function';
  const canCancel = decidable && !local.forbidden
    && state?.canCancel === true && typeof opts.cancel === 'function';
  const deciderLabel = request.deciders.find(
    (d) => d.id === local.resolvedByLabel)?.displayName;
  const view: DecisionCardView = {
    request, phase: local.phase,
    expiresAt: state?.expiresAt ?? request.expiresAt,
    selectedOptionId: local.selectedOptionId,
    resolvedByLabel: deciderLabel ?? local.resolvedByLabel,
    resolvedAt: local.resolvedAt,
    pendingOptionId: local.pendingOptionId,
    cancelling: local.cancelling, canResolve, canCancel,
    unauthorizedReason: decisionUnauthorizedReason({
      decidable, canResolve, forbidden: local.forbidden,
      hasResolver: typeof opts.resolve === 'function',
      hasState: state !== null,
    }),
    errorMessage: local.errorMessage, retryable: local.retryable,
  };
  return { view, choose, retry, cancel };
}
