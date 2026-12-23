import { useCallback, useRef, useState } from 'react';
import {
  isStepUpError, sensitiveChallenge, type SensitiveChallenge,
} from '@/lib/member-admin-api';

/**
 * In-place code confirmation coordinator (ADR-0028 Gate A/B).
 *
 * `runWithStepUp(fn)` runs `fn`; when it fails with
 * `sensitive_confirmation_required` (Gate B: one-shot action-bound
 * confirmation) or `step_up_required` (Gate A assurance missing),
 * the call is parked and the StepUpDialog opens over the current
 * screen — form/context stay intact. Submitting a valid code
 * mints exactly the confirmation each parked sensitive call needs
 * (bound to its action + payload digest) and retries every parked
 * call exactly once; a second failure rejects to its caller
 * instead of reopening (no loop). Cancelling rejects parked calls
 * with their original error. A wrong code keeps the dialog and
 * the unconfirmed parked calls so the user can re-enter.
 * Session soft-lock is handled by the workspace overlay, not here.
 */
export interface StepUpCoordinator {
  open: boolean;
  runWithStepUp: <T>(fn: () => Promise<T>) => Promise<T>;
  submit: (code: string, method?: 'totp' | 'backup-code') => Promise<boolean>;
  cancel: () => void;
}

export interface StepUpProofs {
  stepUp: (code: string, method?: 'totp' | 'backup-code') => Promise<void>;
  confirmSensitive?: (
    code: string, method: 'totp' | 'backup-code',
    action: string, payloadDigest: string,
  ) => Promise<void>;
}

interface PendingCall {
  retry: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  error: unknown;
  challenge: SensitiveChallenge | null;
}

export function useStepUpCoordinator(
  proofs?: StepUpProofs,
): StepUpCoordinator {
  const [open, setOpen] = useState(false);
  const pendingRef = useRef<PendingCall[]>([]);
  const submittingRef = useRef(false);
  // Latest proofs without destabilising callbacks: callers may
  // pass fresh closures on every render.
  const proofsRef = useRef(proofs);
  proofsRef.current = proofs;

  const runWithStepUp = useCallback(
    async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        const challenge = sensitiveChallenge(err);
        const gateA = isStepUpError(err);
        if ((!challenge && !gateA) || !proofsRef.current) throw err;
        if (challenge && !proofsRef.current.confirmSensitive) throw err;
        return new Promise<T>((resolve, reject) => {
          pendingRef.current.push({
            retry: fn as () => Promise<unknown>,
            resolve: resolve as (value: unknown) => void,
            reject,
            error: err,
            challenge,
          });
          setOpen(true);
        });
      }
    },
    [],
  );

  const submit = useCallback(async (
    code: string,
    method: 'totp' | 'backup-code' = 'totp',
  ): Promise<boolean> => {
    const proofsNow = proofsRef.current;
    if (pendingRef.current.length === 0 || !proofsNow ||
        submittingRef.current) {
      return false;
    }
    submittingRef.current = true;
    const parked = pendingRef.current;
    try {
      // Gate A first: assurance may be missing for every call.
      if (parked.some((call) => call.challenge === null)) {
        await proofsNow.stepUp(code, method);
      }
      // One confirmation per parked sensitive call, same code.
      for (const call of parked) {
        if (call.challenge) {
          await proofsNow.confirmSensitive!(
            code, method,
            call.challenge.action, call.challenge.payloadDigest);
        }
        call.challenge = null;
      }
    } catch {
      // Wrong/expired code: keep dialog + unconfirmed calls.
      return false;
    } finally {
      submittingRef.current = false;
    }
    pendingRef.current = [];
    setOpen(false);
    // Retry each parked call exactly once, outside runWithStepUp.
    for (const pending of parked) {
      pending.retry().then(pending.resolve, pending.reject);
    }
    return true;
  }, []);

  const cancel = useCallback(() => {
    const parked = pendingRef.current;
    pendingRef.current = [];
    setOpen(false);
    for (const pending of parked) pending.reject(pending.error);
  }, []);

  return { open, runWithStepUp, submit, cancel };
}
