/**
 * Genuine-activity heartbeat (ADR-0028): real user input only —
 * pointer, key, wheel, touch — throttled to one POST per 30s.
 * Background polls, retries and an idle open tab never call this,
 * so the server soft-locks after 60 minutes without activity.
 * A locked response triggers a routing refresh so the overlay
 * appears immediately instead of at the next poll.
 */
import { useEffect, useRef } from 'react';
import type { HumanSessionApi } from '@/lib/human-session-api';

const THROTTLE_MS = 30_000;

export function useSessionActivity(
  api: HumanSessionApi,
  enabled: boolean,
  onLocked: () => void,
): void {
  const lastSentRef = useRef(0);
  const onLockedRef = useRef(onLocked);
  onLockedRef.current = onLocked;

  useEffect(() => {
    if (!enabled) return;
    const send = () => {
      const now = Date.now();
      if (now - lastSentRef.current < THROTTLE_MS) return;
      lastSentRef.current = now;
      api.activity().catch((err: unknown) => {
        const code = (err as {
          details?: { identityCode?: string };
        })?.details?.identityCode;
        if (code === 'session_locked_inactivity') {
          onLockedRef.current();
        }
      });
    };
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    for (const event of events) {
      window.addEventListener(event, send, { passive: true });
    }
    return () => {
      for (const event of events) {
        window.removeEventListener(event, send);
      }
    };
  }, [api, enabled]);
}
