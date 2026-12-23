/**
 * Access-loss handling for the shared workspace: 401/403 clears
 * the whole security context and reports identity loss; 404 on
 * an open thread drops that thread and its derived data. Both
 * bump the context epoch synchronously, so any in-flight result
 * from before the loss is dropped by the context guards and
 * cannot repopulate what was just cleared. The URL selection
 * is replaced too: Back cannot resurrect the old context.
 */
import {
  useCallback, useRef, type Dispatch, type SetStateAction,
} from 'react';
import type { ViewerMode } from '@kanso-relay/shared';
import { adapterErrorStatus } from '@/lib/conversation-adapter';
import {
  emptyMode, type ModeState, type SelectThreadOptions,
} from './workspace-mode-state';
import type { RailTab } from './right-rail';

export function useWorkspaceFailure(opts: {
  mode: ViewerMode;
  bumpEpoch: () => void;
  clearConversation: () => void;
  setByMode: Dispatch<SetStateAction<Record<ViewerMode, ModeState>>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setRailTab: Dispatch<SetStateAction<RailTab>>;
  onSelectThread?: (
    threadId: string | null, options: SelectThreadOptions) => void;
  onIdentityLost?: () => void;
  onThreadUnavailable?: (threadId: string) => void;
}) {
  const {
    mode, bumpEpoch, clearConversation, setByMode, setError,
    setRailTab,
  } = opts;
  // Parents pass inline closures; always call the latest ones
  // without re-creating the handlers (effect deps stay stable).
  const callbacksRef = useRef(opts);
  callbacksRef.current = opts;

  const clearContext = useCallback(() => {
    bumpEpoch();
    setByMode({ messages: emptyMode(), monitor: emptyMode() });
    clearConversation(); setError(null);
    setRailTab('info');
    callbacksRef.current.onSelectThread?.(
      null, { replace: true, mode });
  }, [bumpEpoch, clearConversation, mode, setByMode, setError,
    setRailTab]);

  const handleFailure = useCallback((err: unknown, threadId?: string) => {
    const status = adapterErrorStatus(err);
    if (status === 401 || status === 403) {
      clearContext();
      callbacksRef.current.onIdentityLost?.();
      return true;
    }
    if (status === 404 && threadId) {
      bumpEpoch(); // access lost: drop thread + derived data
      clearConversation();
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
  }, [bumpEpoch, clearContext, clearConversation, mode, setByMode,
    setError]);

  return { clearContext, handleFailure };
}
