import { useEffect, useState } from 'react';
import type { ActivityEvent } from '@kanso-relay/shared';
import type { RelayApiClient } from './api';
import { listThreadActivity } from './viewer-api';

/**
 * Loads recorded Relay activity for the selected thread when the
 * Hoạt động tab is open. Clears rows on selection/mode change so a
 * previous thread's events never render under a new selection.
 */
export function useThreadActivity(
  api: RelayApiClient | null,
  threadId: string | null,
  enabled: boolean,
  resetKey = '',
) {
  const [activity, setActivity] = useState<ActivityEvent[] | null>(null);
  const [activityState, setActivityState] = useState<'loading' | 'error' | 'ok'>('ok');
  const [activityError, setActivityError] = useState('');
  useEffect(() => {
    setActivity(null);
    if (!api || !enabled || !threadId) return;
    let live = true;
    setActivityState('loading');
    listThreadActivity(api, threadId)
      .then((page) => { if (live) { setActivity(page.data); setActivityState('ok'); } })
      .catch((err: unknown) => {
        if (live) {
          setActivityError(err instanceof Error ? err.message : 'Không tải được hoạt động');
          setActivityState('error');
        }
      });
    return () => { live = false; };
  }, [api, enabled, resetKey, threadId]);
  return { activity, activityState, activityError };
}
