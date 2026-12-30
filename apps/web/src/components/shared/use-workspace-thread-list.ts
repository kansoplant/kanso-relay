/**
 * Thread-list loading for the shared workspace: server order is
 * authoritative, total is the server total, and the first thread
 * auto-opens only on wide viewports (mobile lands on the list).
 * A controlled URL selection (deep-link) always wins. Late
 * responses after unmount/mode change never mirror a selection
 * into the next screen's URL.
 *
 * 30s-flash fix Layer 3: every result is bound to its initiating
 * security context (identity + mode + access fingerprint), the
 * context epoch and the exact adapter/kind tuple. The guard
 * reads the latest rendered tuple, so a response landing after
 * an identity/access/mode change — even before passive-effect
 * cleanups run — cannot repopulate a cleared list.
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
  /** identity + mode + access fingerprint of the initiator. */
  contextKey: string;
  epochRef: { current: number };
  byModeRef: { current: Record<ViewerMode, ModeState> };
  setByMode: Dispatch<SetStateAction<Record<ViewerMode, ModeState>>>;
  setLoading: (loading: boolean) => void;
  setError: (error: string | null) => void;
  onFailure: (err: unknown, threadId?: string) => boolean;
  onSelectThread?: (
    threadId: string | null, options: SelectThreadOptions) => void;
  clearSignal: number;
  /** Bump to reload the list in place (e.g. after creating). */
  refreshSignal?: number;
}) {
  const {
    adapter, mode, kind, contextKey, epochRef, byModeRef, setByMode,
    setLoading, setError, onFailure, onSelectThread, clearSignal,
    refreshSignal = 0,
  } = opts;
  const seqRef = useRef(0);
  const callbacksRef = useRef({ onFailure, onSelectThread });
  callbacksRef.current = { onFailure, onSelectThread };
  const latestRef = useRef({ adapter, mode, kind, contextKey });
  latestRef.current = { adapter, mode, kind, contextKey };

  useEffect(() => { seqRef.current += 1; }, [clearSignal]);

  useEffect(() => {
    const seq = ++seqRef.current;
    const epoch = epochRef.current;
    const isLatest = () => {
      const now = latestRef.current;
      return seq === seqRef.current &&
        now.adapter === adapter && now.mode === mode &&
        now.kind === kind && now.contextKey === contextKey;
    };
    const isCurrent = () => isLatest() && epochRef.current === epoch;
    setLoading(true);
    adapter.listThreads(mode, { kind, limit: 50, offset: 0 })
      .then((page) => {
        if (!isCurrent()) return;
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
            loadedKind: kind,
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
        if (!isCurrent()) return;
        if (!callbacksRef.current.onFailure(err)) {
          setError(err instanceof Error
            ? err.message : 'Không tải được danh sách hội thoại.');
        }
      })
      .finally(() => {
        // Epoch-dropped results still end the loading state;
        // only a superseding request keeps it on.
        if (isLatest()) setLoading(false);
      });
    return () => { seqRef.current += 1; };
  }, [adapter, mode, kind, contextKey, epochRef, byModeRef,
    setByMode, setLoading, setError, refreshSignal]);
}
