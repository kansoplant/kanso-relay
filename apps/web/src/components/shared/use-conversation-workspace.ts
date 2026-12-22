/**
 * Shared conversation state, both entry paths (UI parity).
 * 404 clears the open thread; 401/403/identity change clears
 * the whole context. Server order is authoritative.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ViewerConversationDto, ViewerMode,
} from '@kanso-relay/shared';
import {
  adapterErrorStatus, type ConversationDataAdapter,
  type OwnerObserverManager, type WorkspaceCapabilities,
} from '@/lib/conversation-adapter';
import { useThreadViewers } from './use-thread-viewers';
import { useBoundDownload } from './use-bound-download';
import { useWorkspaceActivity } from './use-workspace-activity';
import { useWorkspaceThreadList } from './use-workspace-thread-list';
import type { RailTab } from './right-rail';

export type {
  ModeState, OpenThreadRequest, SelectThreadOptions,
} from './workspace-mode-state';
import {
  emptyMode, type ModeState, type OpenThreadRequest,
  type SelectThreadOptions,
} from './workspace-mode-state';

export function useConversationWorkspace(opts: {
  adapter: ConversationDataAdapter;
  mode: ViewerMode;
  identityKey: string;
  observerManager?: OwnerObserverManager | null;
  openRequest?: OpenThreadRequest | null;
  onIdentityLost?: () => void;
  /** Controlled URL selection; undefined = uncontrolled. */
  selectedThreadId?: string | null;
  onSelectThread?: (
    threadId: string | null, options: SelectThreadOptions) => void;
  /** Thread vanished / no longer authorised: parent replaces URL. */
  onThreadUnavailable?: (threadId: string) => void;
}) {
  const {
    adapter, mode, identityKey, observerManager, openRequest,
    selectedThreadId,
  } = opts;
  const callbacksRef = useRef(opts);
  callbacksRef.current = opts;
  const [capabilities, setCapabilities] = useState<WorkspaceCapabilities | null>(null);
  const [byMode, setByMode] = useState<Record<ViewerMode, ModeState>>(
    { messages: emptyMode(), monitor: emptyMode() });
  const [conversation, setConversation] = useState<ViewerConversationDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [railTab, setRailTab] = useState<RailTab>('info');
  // Bumped on identity/access loss: derived state/downloads drop.
  const [contextEpoch, setContextEpoch] = useState(0);
  const epochRef = useRef(0);
  const bumpEpoch = useCallback(() => {
    epochRef.current += 1;
    setContextEpoch(epochRef.current);
  }, []);
  const state = byMode[mode];
  const byModeRef = useRef(byMode);
  byModeRef.current = byMode;

  const patch = useCallback((m: ViewerMode, part: Partial<ModeState>) =>
    setByMode((prev) => ({ ...prev, [m]: { ...prev[m], ...part } })), []);

  /** User/auto selection: update state and mirror into the URL. */
  const select = useCallback((
    threadId: string | null, options: SelectThreadOptions = {},
  ) => {
    patch(mode, { selected: threadId, pinned: threadId });
    callbacksRef.current.onSelectThread?.(
      threadId, { ...options, mode });
  }, [mode, patch]);

  // URL is the source of truth when controlled: deep-link,
  // reload and Back/Forward arrive here as a prop change.
  useEffect(() => {
    if (selectedThreadId === undefined) return;
    setByMode((prev) => (prev[mode].selected === selectedThreadId
      ? prev
      : {
        ...prev,
        [mode]: {
          ...prev[mode], selected: selectedThreadId,
          pinned: selectedThreadId,
        },
      }));
  }, [mode, selectedThreadId]);

  const clearContext = useCallback(() => {
    bumpEpoch();
    setByMode({ messages: emptyMode(), monitor: emptyMode() });
    setConversation(null); setError(null);
    setRailTab('info');
    // Clear thread in URL too: Back cannot resurrect old context.
    callbacksRef.current.onSelectThread?.(
      null, { replace: true, mode });
  }, [bumpEpoch, mode]);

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
      callbacksRef.current.onIdentityLost?.();
      return true;
    }
    if (status === 404 && threadId) {
      bumpEpoch(); // access lost: drop thread + derived data
      setConversation(null);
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
      callbacksRef.current.onThreadUnavailable?.(threadId);
      return true;
    }
    return false;
  }, [bumpEpoch, clearContext, mode]);

  useEffect(() => {
    if (!openRequest) return;
    patch(openRequest.mode, {
      selected: openRequest.threadId, pinned: openRequest.threadId,
      kind: 'all',
    });
  }, [openRequest, patch]);

  useWorkspaceThreadList({
    adapter, mode, kind: state.kind, identityKey, byModeRef,
    setByMode, setLoading, setError, onFailure: handleFailure,
    onSelectThread: callbacksRef.current.onSelectThread,
    clearSignal: contextEpoch,
  });

  useEffect(() => {
    setConversation(null);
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

  const { activity, activityState, activityError } =
    useWorkspaceActivity({
      adapter, mode, railTab, selected: state.selected, identityKey,
      clearSignal: contextEpoch, onFailure: handleFailure,
    });

  const viewersState = useThreadViewers(
    observerManager ?? null, state.selected,
    mode === 'monitor' && !!capabilities?.observerManagement,
    identityKey);

  const downloadAsset = useBoundDownload({
    adapter, identityKey, mode, threadId: state.selected,
    epochRef, onFailure: handleFailure,
  });

  return {
    capabilities, state, patch, select, conversation, loading, error,
    railTab, setRailTab, activity, activityState, activityError,
    viewersState, downloadAsset, clearContext, contextEpoch,
  };
}
