import { useEffect, useRef } from 'react';

/**
 * Polling hook for the dashboard (M4). The Relay has no WebSocket
 * (ADR-0008), so pages refresh over REST on a fixed interval.
 *
 * - Calls `fn` immediately on mount / when deps change, then every
 *   `intervalMs`.
 * - Pauses while the tab is hidden and resumes (with an immediate
 *   refresh) when it becomes visible again, so idle tabs do not burn
 *   API quota or rate-limit budget.
 * - `enabled` false stops polling entirely (e.g. while logged out).
 */
export function usePoll(
  fn: () => void,
  intervalMs: number,
  enabled = true,
  deps: unknown[] = [],
) {
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (!enabled) return undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    const tick = () => fnRef.current();
    const start = () => {
      timer = setInterval(tick, intervalMs);
    };

    tick();
    start();

    const onVisibility = () => {
      if (document.hidden) {
        if (timer !== undefined) clearInterval(timer);
        timer = undefined;
      } else {
        tick();
        start();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      if (timer !== undefined) clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // Deps are intentionally the interval + the caller's deps, not `fn`
    // itself: `fn` is held in a ref so its identity never restarts polling.
  }, [enabled, intervalMs, ...deps]);
}

/** Default refresh interval for dashboard pages (10–15 s per the M4
 *  brief). Pages use 12 s unless they say otherwise. */
export const DEFAULT_POLL_INTERVAL_MS = 12_000;
