/**
 * Shared conversation state, both entry paths (UI parity).
 * 404 clears the open thread; 401/403/identity change clears
 * the whole context. Server order is authoritative.
 *
 * 30s-flash fix Layer 3: security context = identity + mode +
 * access fingerprint. Identity/access change clears protected
 * content during render (before paint, before the replacement
 * request resolves) and bumps the epoch so late old-context
 * responses never repopulate it. Retention while refetching
 * is stale-while-revalidate inside that exact context only.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ViewerMode } from '@kanso-relay/shared';
import type {
  ConversationDataAdapter, OwnerObserverManager,
  WorkspaceCapabilities,
} from '@/lib/conversation-adapter';
import { useThreadViewers } from './use-thread-viewers';
import { useBoundDownload } from './use-bound-download';
import { useWorkspaceActivity } from './use-workspace-activity';
import { useWorkspaceConversation } from './use-workspace-conversation';
import { useWorkspaceThreadList } from './use-workspace-thread-list';
import { useWorkspaceFailure } from './use-workspace-failure';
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
  /** Explicit access fingerprint; any change is a new context. */
  accessKey?: string;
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
  const accessKey = opts.accessKey ?? '';
  const accessContextKey =
    `${identityKey.length}:${identityKey}|${accessKey}`;
  const contextKey = `${accessContextKey}|${mode}`;
  const callbacksRef = useRef(opts);
  callbacksRef.current = opts;
  const [capabilities, setCapabilities] = useState<WorkspaceCapabilities | null>(null);
  const [byMode, setByMode] = useState<Record<ViewerMode, ModeState>>(
    { messages: emptyMode(), monitor: emptyMode() });
  const [listRefresh, setListRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [railTab, setRailTab] = useState<RailTab>('info');
  const [contextEpoch, setContextEpoch] = useState(0); // identity/access loss
  const epochRef = useRef(0);
  const bumpEpoch = useCallback(() => {
    epochRef.current += 1;
    setContextEpoch(epochRef.current);
  }, []);
  const state = byMode[mode];
  const byModeRef = useRef(byMode);
  byModeRef.current = byMode;

  // Identity/access change: clear protected content in the same
  // render that first sees the new context. The epoch bump is
  // synchronous, so in-flight old-context results are dropped
  // even if they resolve before passive effects run.
  const [seen, setSeen] = useState({ accessContextKey, mode });
  if (seen.accessContextKey !== accessContextKey) {
    setSeen({ accessContextKey, mode });
    setByMode({ messages: emptyMode(), monitor: emptyMode() });
    setCapabilities(null); setError(null); setRailTab('info');
    epochRef.current += 1;
    setContextEpoch(epochRef.current);
  } else if (seen.mode !== mode) {
    setSeen({ accessContextKey, mode });
    setError(null);
  }
  // Mirror the clear into the URL after commit: Back cannot
  // resurrect the previous context's thread.
  const deselectedForRef = useRef(accessContextKey);
  useEffect(() => {
    if (deselectedForRef.current === accessContextKey) return;
    deselectedForRef.current = accessContextKey;
    callbacksRef.current.onSelectThread?.(
      null, { replace: true, mode });
  }, [accessContextKey, mode]);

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

  const failureRef = useRef<
    (err: unknown, threadId?: string) => boolean>(() => false);
  const conv = useWorkspaceConversation({
    adapter, mode, selected: state.selected, contextKey, epochRef,
    setError, onFailure: (err, threadId) => failureRef.current(err, threadId),
  });
  const { conversation, clearConversation } = conv;

  const { clearContext, handleFailure } = useWorkspaceFailure({
    mode, bumpEpoch, clearConversation, setByMode, setError,
    setRailTab, onSelectThread: opts.onSelectThread,
    onIdentityLost: opts.onIdentityLost,
    onThreadUnavailable: opts.onThreadUnavailable,
  });
  failureRef.current = handleFailure;

  // Capabilities are bound to identity+access (not mode): a late
  // result from a previous identity/access/adapter/epoch drops.
  const capsLatestRef = useRef({ adapter, accessContextKey });
  capsLatestRef.current = { adapter, accessContextKey };
  useEffect(() => {
    const epoch = epochRef.current;
    const isCurrent = () => {
      const now = capsLatestRef.current;
      return now.adapter === adapter &&
        now.accessContextKey === accessContextKey &&
        epochRef.current === epoch;
    };
    adapter.capabilities()
      .then((caps) => { if (isCurrent()) setCapabilities(caps); })
      .catch(() => { if (isCurrent()) setCapabilities(null); });
  }, [adapter, accessContextKey]);

  useEffect(() => {
    if (!openRequest) return;
    patch(openRequest.mode, {
      selected: openRequest.threadId, pinned: openRequest.threadId,
      kind: 'all',
    });
  }, [openRequest, patch]);

  useWorkspaceThreadList({
    adapter, mode, kind: state.kind, contextKey, epochRef, byModeRef,
    setByMode, setLoading, setError, onFailure: handleFailure,
    onSelectThread: callbacksRef.current.onSelectThread,
    clearSignal: contextEpoch, refreshSignal: listRefresh,
  });

  const { activity, activityState, activityError } =
    useWorkspaceActivity({
      adapter, mode, railTab, selected: state.selected, contextKey,
      epochRef, clearSignal: contextEpoch, onFailure: handleFailure,
    });
  const viewersState = useThreadViewers(
    observerManager ?? null, state.selected,
    mode === 'monitor' && !!capabilities?.observerManagement,
    contextKey);

  const downloadAsset = useBoundDownload({
    adapter, identityKey, accessKey, mode, threadId: state.selected,
    epochRef, onFailure: handleFailure,
  });
  return {
    capabilities, state, patch, select, conversation, loading, error,
    railTab, setRailTab, activity, activityState, activityError,
    viewersState, downloadAsset, clearContext, contextEpoch, handleFailure,
    refreshConversation: conv.refreshConversation,
    conversationState: conv.conversationState,
    refreshThreadList: () => setListRefresh((n) => n + 1),
  };
}
