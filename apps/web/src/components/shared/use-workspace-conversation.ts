/**
 * Open-conversation loading (30s-flash fix Layer 3):
 * stale-while-revalidate only inside the exact security
 * context. The loaded conversation is retained across a
 * background refetch only while identity, mode, access
 * fingerprint and selected thread are all unchanged; any of
 * them changing clears it during render, before paint and
 * before the replacement request resolves. A late response
 * from an older context/epoch/adapter/thread never commits —
 * the guard reads the latest rendered tuple, so it holds even
 * before passive-effect cleanups run.
 */
import {
  useCallback, useEffect, useRef, useState,
  type Dispatch, type SetStateAction,
} from 'react';
import type {
  ViewerConversationDto, ViewerMode,
} from '@kanso-relay/shared';
import type { ConversationDataAdapter } from '@/lib/conversation-adapter';

export function useWorkspaceConversation(opts: {
  adapter: ConversationDataAdapter;
  mode: ViewerMode;
  selected: string | null;
  /** identity + mode + access fingerprint of the initiator. */
  contextKey: string;
  epochRef: { current: number };
  setError: Dispatch<SetStateAction<string | null>>;
  onFailure: (err: unknown, threadId?: string) => boolean;
}) {
  const { adapter, mode, selected, contextKey, epochRef, setError } = opts;
  const [conversation, setConversation] =
    useState<ViewerConversationDto | null>(null);
  // File tab state: loading until this thread's messages land,
  // error when they fail; a same-thread refresh keeps 'ready'
  // (stale-while-revalidate) so File never flashes empty.
  const [conversationState, setConversationState] =
    useState<'loading' | 'ready' | 'error'>('loading');
  // Bumped after a successful human send so the timeline
  // refetches the server-ordered conversation (no fake local
  // bubble, no invented seen/ACK state).
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [seen, setSeen] = useState({ contextKey, selected });
  if (seen.contextKey !== contextKey || seen.selected !== selected) {
    setSeen({ contextKey, selected });
    setConversation(null);
    setConversationState('loading');
  }
  const latestRef = useRef({ adapter, mode, selected, contextKey });
  latestRef.current = { adapter, mode, selected, contextKey };
  const failureRef = useRef(opts.onFailure);
  failureRef.current = opts.onFailure;

  useEffect(() => {
    if (!selected) return;
    const epoch = epochRef.current;
    const isCurrent = () => {
      const now = latestRef.current;
      return now.adapter === adapter && now.mode === mode &&
        now.selected === selected && now.contextKey === contextKey &&
        epochRef.current === epoch;
    };
    adapter.getConversation(mode, selected, { limit: 50, offset: 0 })
      .then((result) => {
        if (isCurrent()) {
          setConversation(result); setConversationState('ready');
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return;
        setConversationState('error');
        if (!failureRef.current(err, selected)) {
          setError(err instanceof Error
            ? err.message : 'Không mở được hội thoại này.');
        }
      });
  }, [adapter, mode, selected, contextKey, epochRef, setError,
    refreshNonce]);

  const clearConversation = useCallback(() => setConversation(null), []);
  const refreshConversation = useCallback(
    () => setRefreshNonce((n) => n + 1), []);
  return {
    conversation, conversationState, clearConversation,
    refreshConversation,
  };
}
