/**
 * Activity loading for the shared workspace: recorded Relay
 * events only, loaded when the Hoạt động tab is open. Clears on
 * thread/mode/identity/access change; failures route through
 * the workspace failure handler (404/401/403 clear context).
 *
 * 30s-flash fix Layer 3: retention is stale-while-revalidate
 * only inside the exact security context (identity + mode +
 * access fingerprint + selected thread). Context or thread
 * change clears during render, before the replacement request
 * resolves; a late response from an older context/epoch/
 * adapter/tab never commits.
 */
import { useEffect, useRef, useState } from 'react';
import type { ActivityEvent, ViewerMode } from '@kanso-relay/shared';
import type { ConversationDataAdapter } from '@/lib/conversation-adapter';
import type { RailTab } from './right-rail';

export function useWorkspaceActivity(opts: {
  adapter: ConversationDataAdapter;
  mode: ViewerMode;
  railTab: RailTab;
  selected: string | null;
  /** identity + mode + access fingerprint of the initiator. */
  contextKey: string;
  epochRef: { current: number };
  clearSignal: number;
  onFailure: (err: unknown, threadId?: string) => boolean;
}) {
  const {
    adapter, mode, railTab, selected, contextKey, epochRef,
    clearSignal, onFailure,
  } = opts;
  const [activity, setActivity] = useState<ActivityEvent[] | null>(null);
  const [activityState, setActivityState] =
    useState<'loading' | 'error' | 'ok'>('ok');
  const [activityError, setActivityError] = useState('');
  const [seen, setSeen] = useState({ contextKey, selected });
  if (seen.contextKey !== contextKey || seen.selected !== selected) {
    setSeen({ contextKey, selected });
    setActivity(null); setActivityError(''); setActivityState('ok');
  }
  const latestRef = useRef({ adapter, mode, railTab, selected, contextKey });
  latestRef.current = { adapter, mode, railTab, selected, contextKey };
  const failureRef = useRef(onFailure);
  failureRef.current = onFailure;

  useEffect(() => {
    setActivity(null); setActivityError(''); setActivityState('ok');
  }, [clearSignal]);

  useEffect(() => {
    if (railTab !== 'activity' || !selected) return;
    const epoch = epochRef.current;
    const isCurrent = () => {
      const now = latestRef.current;
      return now.adapter === adapter && now.mode === mode &&
        now.railTab === railTab && now.selected === selected &&
        now.contextKey === contextKey && epochRef.current === epoch;
    };
    setActivityState('loading');
    adapter.listActivity(mode, selected, { limit: 50, offset: 0 })
      .then((page) => {
        if (isCurrent()) { setActivity(page.data); setActivityState('ok'); }
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return;
        if (failureRef.current(err, selected)) return;
        setActivityError(err instanceof Error ? err.message : '');
        setActivityState('error');
      });
  }, [adapter, mode, railTab, selected, contextKey, epochRef]);

  return { activity, activityState, activityError };
}
