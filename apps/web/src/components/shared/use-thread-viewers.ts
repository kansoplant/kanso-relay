import { useCallback, useEffect, useState } from 'react';
import type { ThreadViewer } from '@/lib/identity-api';
import type { OwnerObserverManager } from '@/lib/conversation-adapter';
import { identityErrorMessage } from '@/lib/member-admin-api';

/**
 * Monitor viewers of one thread + server capability, via the
 * cookie OwnerObserverManager only (UI parity): the kv_ token
 * workspace passes no manager, so it never fires an identity
 * request and never borrows a browser cookie. canManageViewers
 * is scoped per thread+session: changing either clears the old
 * result before fetching. A failed fetch only hides this
 * surface — it never logs out or clears workspace data.
 */
export function useThreadViewers(
  manager: OwnerObserverManager | null,
  threadId: string | null,
  enabled: boolean,
  contextKey = '',
) {
  const [viewers, setViewers] = useState<ThreadViewer[]>([]);
  const [canManageViewers, setCanManageViewers] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setViewers([]);
    setCanManageViewers(false);
    setError(null);
    if (!manager || !threadId || !enabled) return;
    setLoading(true);
    try {
      const result = await manager.listThreadViewers(threadId);
      setViewers(result.viewers.filter((v) => v.active));
      setCanManageViewers(result.canManageViewers);
    } catch (err) {
      setError(identityErrorMessage(err));
      setCanManageViewers(false);
    } finally {
      setLoading(false);
    }
  }, [manager, threadId, enabled, contextKey]);

  useEffect(() => { void load(); }, [load]);
  return { viewers, canManageViewers, loading, error, load };
}
