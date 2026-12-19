import { useCallback, useEffect, useState } from 'react';
import type { IdentityApi, ThreadViewer } from '@/lib/identity-api';
import { identityErrorMessage } from '@/lib/member-admin-api';

/**
 * Monitor viewers of one thread + server capability. App supplies
 * the identity api at runtime for viewer sessions too; the server
 * capability (`canManageViewers`) gates the observer controls, so
 * a plain viewer sees the panel read-only or not at all.
 */
export function useThreadViewers(
  api: IdentityApi | null, threadId: string | null, enabled: boolean,
) {
  const [viewers, setViewers] = useState<ThreadViewer[]>([]);
  const [canManageViewers, setCanManageViewers] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!api?.listThreadViewers || !threadId || !enabled) {
      setViewers([]);
      setCanManageViewers(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const result = await api.listThreadViewers(threadId);
      setViewers(result.viewers.filter((v) => v.active));
      setCanManageViewers(result.canManageViewers);
    } catch (err) {
      setError(identityErrorMessage(err));
      setCanManageViewers(false);
    } finally {
      setLoading(false);
    }
  }, [api, threadId, enabled]);

  useEffect(() => { void load(); }, [load]);
  return { viewers, canManageViewers, loading, error, load };
}
