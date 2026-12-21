import { useCallback, useEffect, useRef, useState } from 'react';
import type { ThreadViewer } from '@/lib/identity-api';
import type { OwnerObserverManager } from '@/lib/conversation-adapter';
import { identityErrorMessage } from '@/lib/member-admin-api';

interface ViewersResult {
  manager: OwnerObserverManager | null;
  threadId: string | null;
  enabled: boolean;
  contextKey: string;
  viewers: ThreadViewer[];
  canManageViewers: boolean;
  error: string | null;
}

/**
 * Monitor viewers of one thread + server capability, via the
 * cookie OwnerObserverManager only (UI parity): the kv_ token
 * workspace passes no manager, so it never fires an identity
 * request and never borrows a browser cookie. canManageViewers
 * is scoped per thread+session: changing either clears the old
 * result before fetching. A failed fetch only hides this
 * surface — it never logs out or clears workspace data.
 *
 * Every load is generation-bound: a late response (success,
 * error or finally) from an older thread/session/org, a manual
 * reload, a disable or an unmount can never overwrite the
 * current thread's viewers — acting on stale viewers could
 * revoke an observer of the wrong thread. The exposed result
 * is also keyed to the current props, so even the render gap
 * before the reload effect runs shows nothing stale.
 */
export function useThreadViewers(
  manager: OwnerObserverManager | null,
  threadId: string | null,
  enabled: boolean,
  contextKey = '',
) {
  const [result, setResult] = useState<ViewersResult | null>(null);
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);

  const load = useCallback(async () => {
    const gen = ++generation.current;
    setResult(null);
    if (!manager || !threadId || !enabled) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const fetched = await manager.listThreadViewers(threadId);
      if (gen !== generation.current) return;
      setResult({
        manager, threadId, enabled, contextKey,
        viewers: fetched.viewers.filter((v) => v.active),
        canManageViewers: fetched.canManageViewers,
        error: null,
      });
    } catch (err) {
      if (gen !== generation.current) return;
      setResult({
        manager, threadId, enabled, contextKey,
        viewers: [], canManageViewers: false,
        error: identityErrorMessage(err),
      });
    } finally {
      if (gen === generation.current) setLoading(false);
    }
  }, [manager, threadId, enabled, contextKey]);

  useEffect(() => {
    void load();
    // Invalidate any in-flight load on thread/session/org
    // change, disable or unmount before the next load starts.
    return () => { generation.current += 1; };
  }, [load]);

  const current = result
    && result.manager === manager
    && result.threadId === threadId
    && result.enabled === enabled
    && result.contextKey === contextKey
    ? result : null;
  return {
    viewers: current?.viewers ?? [],
    canManageViewers: current?.canManageViewers ?? false,
    loading,
    error: current?.error ?? null,
    load,
  };
}
