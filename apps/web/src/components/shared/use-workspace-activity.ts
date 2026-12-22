/**
 * Activity loading for the shared workspace: recorded Relay
 * events only, loaded when the Hoạt động tab is open. Clears on
 * thread/mode/identity change; failures route through the
 * workspace failure handler (404/401/403 clear context).
 */
import { useEffect, useState } from 'react';
import type { ActivityEvent, ViewerMode } from '@kanso-relay/shared';
import type { ConversationDataAdapter } from '@/lib/conversation-adapter';
import type { RailTab } from './right-rail';

export function useWorkspaceActivity(opts: {
  adapter: ConversationDataAdapter;
  mode: ViewerMode;
  railTab: RailTab;
  selected: string | null;
  identityKey: string;
  clearSignal: number;
  onFailure: (err: unknown, threadId?: string) => boolean;
}) {
  const {
    adapter, mode, railTab, selected, identityKey, clearSignal,
    onFailure,
  } = opts;
  const [activity, setActivity] = useState<ActivityEvent[] | null>(null);
  const [activityState, setActivityState] =
    useState<'loading' | 'error' | 'ok'>('ok');
  const [activityError, setActivityError] = useState('');

  useEffect(() => { setActivity(null); }, [clearSignal]);

  useEffect(() => {
    setActivity(null);
    if (railTab !== 'activity' || !selected) return;
    let live = true;
    setActivityState('loading');
    adapter.listActivity(mode, selected, { limit: 50, offset: 0 })
      .then((page) => {
        if (live) { setActivity(page.data); setActivityState('ok'); }
      })
      .catch((err: unknown) => {
        if (!live) return;
        if (onFailure(err, selected)) return;
        setActivityError(err instanceof Error ? err.message : '');
        setActivityState('error');
      });
    return () => { live = false; };
  }, [adapter, mode, railTab, selected, identityKey, onFailure]);

  return { activity, activityState, activityError };
}
