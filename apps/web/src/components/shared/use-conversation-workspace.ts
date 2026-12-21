/**
 * Shared conversation state, both entry paths (UI parity).
 * 404 clears the open thread; 401/403/identity change clears
 * the whole context. Server order is authoritative.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ActivityEvent, ThreadDto, ViewerConversationDto, ViewerMode,
} from '@kanso-relay/shared';
import {
  adapterErrorStatus, type ConversationDataAdapter,
  type OwnerObserverManager, type ThreadKindFilter,
  type WorkspaceCapabilities,
} from '@/lib/conversation-adapter';
import { useThreadViewers } from './use-thread-viewers';
import { useBoundDownload } from './use-bound-download';
import type { RailTab } from './right-rail';

export interface ModeState {
  threads: ThreadDto[]; selected: string | null;
  pinned: string | null; kind: ThreadKindFilter; loaded: boolean;
}
const emptyMode = (): ModeState => ({
  threads: [], selected: null, pinned: null, kind: 'all', loaded: false,
});
export interface OpenThreadRequest {
  mode: ViewerMode; threadId: string; nonce: number;
}

export function useConversationWorkspace(opts: {
  adapter: ConversationDataAdapter;
  mode: ViewerMode;
  identityKey: string;
  observerManager?: OwnerObserverManager | null;
  openRequest?: OpenThreadRequest | null;
  onIdentityLost?: () => void;
}) {
  const { adapter, mode, identityKey, observerManager, openRequest } = opts;
  const [capabilities, setCapabilities] = useState<WorkspaceCapabilities | null>(null);
  const [byMode, setByMode] = useState<Record<ViewerMode, ModeState>>(
    { messages: emptyMode(), monitor: emptyMode() });
  const [conversation, setConversation] = useState<ViewerConversationDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [railTab, setRailTab] = useState<RailTab>('info');
  const [activity, setActivity] = useState<ActivityEvent[] | null>(null);
  const [activityState, setActivityState] = useState<'loading' | 'error' | 'ok'>('ok');
  const [activityError, setActivityError] = useState('');
  const listSeq = useRef(0);
  // Bumped on identity/access loss: derived UI state and
  // pending downloads bound to the old context get dropped.
  const [contextEpoch, setContextEpoch] = useState(0);
  const epochRef = useRef(0);
  const bumpEpoch = useCallback(() => {
    epochRef.current += 1;
    setContextEpoch(epochRef.current);
  }, []);
  const state = byMode[mode];

  const patch = useCallback((m: ViewerMode, part: Partial<ModeState>) =>
    setByMode((prev) => ({ ...prev, [m]: { ...prev[m], ...part } })), []);

  const clearContext = useCallback(() => {
    listSeq.current += 1;
    bumpEpoch();
    setByMode({ messages: emptyMode(), monitor: emptyMode() });
    setConversation(null); setActivity(null); setError(null);
    setRailTab('info');
  }, [bumpEpoch]);

  const identityRef = useRef(identityKey);
  useEffect(() => {
    if (identityRef.current !== identityKey) {
      identityRef.current = identityKey;
      clearContext();
    }
  }, [identityKey, clearContext]);

  useEffect(() => {
    let live = true;
    adapter.capabilities()
      .then((caps) => { if (live) setCapabilities(caps); })
      .catch(() => { if (live) setCapabilities(null); });
    return () => { live = false; };
  }, [adapter, identityKey]);

  const handleFailure = useCallback((err: unknown, threadId?: string) => {
    const status = adapterErrorStatus(err);
    if (status === 401 || status === 403) {
      clearContext();
      opts.onIdentityLost?.();
      return true;
    }
    if (status === 404 && threadId) {
      bumpEpoch(); // access lost: drop thread + derived data
      setConversation(null); setActivity(null);
      setByMode((prev) => ({
        ...prev,
        [mode]: {
          ...prev[mode],
          threads: prev[mode].threads.filter((t) => t.id !== threadId),
          selected: prev[mode].selected === threadId
            ? null : prev[mode].selected,
          pinned: prev[mode].pinned === threadId ? null : prev[mode].pinned,
        },
      }));
      setError('Hội thoại này không còn khả dụng với quyền hiện tại.');
      return true;
    }
    return false;
  }, [bumpEpoch, clearContext, mode, opts]);

  useEffect(() => {
    if (!openRequest) return;
    patch(openRequest.mode, {
      selected: openRequest.threadId, pinned: openRequest.threadId,
      kind: 'all',
    });
  }, [openRequest, patch]);

  useEffect(() => {
    const seq = ++listSeq.current;
    setLoading(true);
    adapter.listThreads(mode, {
      kind: state.kind, limit: 50, offset: 0,
    }).then((page) => {
      if (seq !== listSeq.current) return;
      setByMode((prev) => ({
        ...prev,
        [mode]: {
          ...prev[mode], threads: page.data, loaded: true,
          selected: prev[mode].selected
            && (prev[mode].pinned === prev[mode].selected
              || page.data.some((t) => t.id === prev[mode].selected))
            ? prev[mode].selected : (page.data[0]?.id ?? null),
        },
      }));
      setError(null);
    }).catch((err: unknown) => {
      if (seq !== listSeq.current) return;
      if (!handleFailure(err)) {
        setError(err instanceof Error
          ? err.message : 'Không tải được danh sách hội thoại.');
      }
    }).finally(() => { if (seq === listSeq.current) setLoading(false); });
  }, [adapter, mode, state.kind, identityKey, handleFailure]);

  useEffect(() => {
    setConversation(null); setActivity(null);
    if (!state.selected) return;
    let live = true;
    adapter.getConversation(mode, state.selected, { limit: 50, offset: 0 })
      .then((result) => {
        if (live) { setConversation(result); setError(null); }
      })
      .catch((err: unknown) => {
        if (!live) return;
        if (!handleFailure(err, state.selected ?? undefined)) {
          setError(err instanceof Error
            ? err.message : 'Không mở được hội thoại này.');
        }
      });
    return () => { live = false; };
  }, [adapter, mode, state.selected, identityKey, handleFailure]);

  useEffect(() => {
    setActivity(null);
    if (railTab !== 'activity' || !state.selected) return;
    let live = true;
    setActivityState('loading');
    adapter.listActivity(mode, state.selected, { limit: 50, offset: 0 })
      .then((page) => {
        if (live) { setActivity(page.data); setActivityState('ok'); }
      })
      .catch((err: unknown) => {
        if (!live) return;
        if (handleFailure(err, state.selected ?? undefined)) return;
        setActivityError(err instanceof Error ? err.message : '');
        setActivityState('error');
      });
    return () => { live = false; };
  }, [adapter, mode, railTab, state.selected, identityKey, handleFailure]);

  const viewersState = useThreadViewers(
    observerManager ?? null, state.selected,
    mode === 'monitor' && !!capabilities?.observerManagement,
    identityKey);

  const downloadAsset = useBoundDownload({
    adapter, identityKey, mode, threadId: state.selected,
    epochRef, onFailure: handleFailure,
  });

  return {
    capabilities, state, patch, conversation, loading, error,
    railTab, setRailTab, activity, activityState, activityError,
    viewersState, downloadAsset, clearContext, contextEpoch,
  };
}
