import { useCallback, useRef, useState } from 'react';
import { isStepUpError } from '@/lib/member-admin-api';

/**
 * Shared step-up (TOTP re-confirmation) coordinator for the
 * Settings > Members surface (M9 Slice 3).
 *
 * `runWithStepUp(fn)` runs `fn`; when it fails with
 * `step_up_required` the call is parked and the StepUpDialog opens
 * (`open`). Submitting a valid code retries every parked call
 * exactly once — a second step-up failure rejects to that caller
 * instead of reopening the dialog (no loop). Cancelling clears the
 * parked calls and rejects them with their original step-up error
 * so callers surface it. A wrong code keeps the dialog open with
 * the parked calls intact. Without a `stepUp` proof function
 * step-up errors reject unchanged.
 */
export interface StepUpCoordinator {
  open: boolean;
  runWithStepUp: <T>(fn: () => Promise<T>) => Promise<T>;
  submit: (code: string, method?: 'totp' | 'backup-code') => Promise<boolean>;
  cancel: () => void;
}

interface PendingCall {
  retry: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  error: unknown;
}

export function useStepUpCoordinator(
  stepUp?: (code: string, method?: 'totp' | 'backup-code') => Promise<void>,
): StepUpCoordinator {
  const [open, setOpen] = useState(false);
  const pendingRef = useRef<PendingCall[]>([]);
  const submittingRef = useRef(false);
  // Latest proof function without destabilising the callbacks below:
  // callers may pass a fresh closure on every render.
  const stepUpRef = useRef(stepUp);
  stepUpRef.current = stepUp;

  const runWithStepUp = useCallback(
    async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        if (!isStepUpError(err) || !stepUpRef.current) throw err;
        return new Promise<T>((resolve, reject) => {
          pendingRef.current.push({
            retry: fn as () => Promise<unknown>,
            resolve: resolve as (value: unknown) => void,
            reject,
            error: err,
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
    if (pendingRef.current.length === 0 || !stepUpRef.current ||
        submittingRef.current) {
      return false;
    }
    submittingRef.current = true;
    try {
      await stepUpRef.current(code, method);
    } catch {
      // Wrong/expired code: keep the dialog and the parked calls so
      // the user can re-enter; StepUpDialog shows its own error.
      return false;
    } finally {
      submittingRef.current = false;
    }
    const parked = pendingRef.current;
    pendingRef.current = [];
    setOpen(false);
    // Retry each parked call exactly once, outside runWithStepUp:
    // a second step_up_required rejects to its caller, never reopens.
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
