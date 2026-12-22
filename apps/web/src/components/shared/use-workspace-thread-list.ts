/**
 * Thread-list loading for the shared workspace: server order is
 * authoritative, total is the server total, and the first thread
 * auto-opens only on wide viewports (mobile lands on the list).
 * A controlled URL selection (deep-link) always wins. Late
 * responses after unmount/mode change never mirror a selection
 * into the next screen's URL.
 */
import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import type { ViewerMode } from '@kanso-relay/shared';
import type { ConversationDataAdapter } from '@/lib/conversation-adapter';
import {
  isWideViewport, type ModeState, type SelectThreadOptions,
} from './workspace-mode-state';

export function useWorkspaceThreadList(opts: {
  adapter: ConversationDataAdapter;
  mode: ViewerMode;
  kind: ModeState['kind'];
  identityKey: string;
  byModeRef: { current: Record<ViewerMode, ModeState> };
  setByMode: Dispatch<SetStateAction<Record<ViewerMode, ModeState>>>;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
  onFailure: (err: unknown, threadId?: string) => boolean;
  onSelectThread?: (
    threadId: string | null, options: SelectThreadOptions) => void;
  clearSignal: number;
}) {
  const {
    adapter, mode, kind, identityKey, byModeRef, setByMode,
    setLoading, setError, onFailure, onSelectThread, clearSignal,
  } = opts;
  const seqRef = useRef(0);
  const callbacksRef = useRef({ onFailure, onSelectThread });
  callbacksRef.current = { onFailure, onSelectThread };

  useEffect(() => { seqRef.current += 1; }, [clearSignal]);

  useEffect(() => {
    const seq = ++seqRef.current;
    setLoading(true);
    adapter.listThreads(mode, { kind, limit: 50, offset: 0 })
      .then((page) => {
        if (seq !== seqRef.current) return;
        const current = byModeRef.current[mode];
        const keep = current.selected
          && (current.pinned === current.selected
            || page.data.some((t) => t.id === current.selected))
          ? current.selected : null;
        const selected = keep
          ?? (isWideViewport() ? (page.data[0]?.id ?? null) : null);
        setByMode((prev) => ({
          ...prev,
          [mode]: {
            ...prev[mode], threads: page.data, loaded: true,
            total: page.total, selected,
            pinned: keep ? prev[mode].pinned : selected,
          },
        }));
        if (!keep && selected) {
          callbacksRef.current.onSelectThread?.(
            selected, { replace: true, mode });
        }
        setError(null);
      })
      .catch((err: unknown) => {
        if (seq !== seqRef.current) return;
        if (!callbacksRef.current.onFailure(err)) {
          setError(err instanceof Error
            ? err.message : 'Không tải được danh sách hội thoại.');
        }
      })
      .finally(() => {
        if (seq === seqRef.current) setLoading(false);
      });
    return () => { seqRef.current += 1; };
  }, [adapter, mode, kind, identityKey]);
}
