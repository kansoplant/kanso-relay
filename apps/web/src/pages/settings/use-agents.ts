import { useCallback, useEffect, useRef, useState } from 'react';
import type { IdentityApi, SettingsAgent } from '@/lib/identity-api';
import { identityErrorMessage } from '@/lib/member-admin-api';
import { useStepUpCoordinator } from './use-step-up-coordinator';

const PAGE_SIZE = 50;

/** State + actions for Settings > Agent và mã (S2, Owner-only). */
export function useAgents(api: IdentityApi) {
  const [agents, setAgents] = useState<SettingsAgent[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const offsetRef = useRef(0);
  const stepUp = useStepUpCoordinator(
    api.stepUp ? {
      stepUp: (code, method) => api.stepUp!(code, method),
      confirmSensitive: api.confirmSensitive
        ? (code, method, action, digest) =>
          api.confirmSensitive!(code, method, action, digest)
        : undefined,
    } : undefined);
  const { runWithStepUp } = stepUp;

  const load = useCallback(async () => {
    if (!api.listSettingsAgents) {
      setError('Chỉ Chủ sở hữu mới quản lý được agent và mã.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const page = await runWithStepUp(() =>
        api.listSettingsAgents!({ limit: PAGE_SIZE, offset: 0 }));
      offsetRef.current = page.data.length;
      setAgents(page.data);
      setTotal(page.total);
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [api, runWithStepUp]);

  useEffect(() => { void load(); }, [load]);

  /**
   * Refresh the already-loaded window in place (token issue /
   * revoke changes `activeTokenCount` on the card behind the
   * detail dialog). The API clamps `limit` to 100, so a window
   * loaded past 100 agents must be refetched page by page —
   * one oversized request would silently shrink the window to
   * the first 100. Collect every page first and swap the list
   * once, so a mid-refresh failure keeps the old window, and
   * skip the loading state so the list does not flash.
   */
  const refreshLoaded = useCallback(async () => {
    if (!api.listSettingsAgents) return;
    const target = Math.max(PAGE_SIZE, offsetRef.current);
    try {
      const { data, total } = await runWithStepUp(async () => {
        const collected: SettingsAgent[] = [];
        let total = 0;
        while (collected.length < target) {
          const page = await api.listSettingsAgents!({
            limit: Math.min(PAGE_SIZE, target - collected.length),
            offset: collected.length,
          });
          total = page.total;
          collected.push(...page.data);
          if (page.data.length === 0 || collected.length >= total) break;
        }
        return { data: collected, total };
      });
      offsetRef.current = data.length;
      setAgents(data);
      setTotal(total);
    } catch (err) {
      setError(identityErrorMessage(err));
    }
  }, [api, runWithStepUp]);

  const loadMore = useCallback(async () => {
    if (!api.listSettingsAgents || busyId) return;
    setBusyId('more');
    try {
      const page = await runWithStepUp(() => api.listSettingsAgents!({
        limit: PAGE_SIZE, offset: offsetRef.current,
      }));
      offsetRef.current += page.data.length;
      setAgents((prev) => [...prev, ...page.data]);
      setTotal(page.total);
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  }, [api, busyId, runWithStepUp]);

  const run = useCallback(async (
    id: string, fn: () => Promise<void>, done: string,
  ): Promise<boolean> => {
    if (busyId) return false;
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      await runWithStepUp(fn);
      setNotice(done);
      await load();
      return true;
    } catch (err) {
      setError(identityErrorMessage(err));
      return false;
    } finally {
      setBusyId(null);
    }
  }, [busyId, load, runWithStepUp]);

  const create = useCallback(
    (handle: string, displayName: string, title: string) =>
      run('create', async () => {
        await api.createSettingsAgent!({
          handle,
          ...(displayName ? { displayName } : {}),
          ...(title ? { title } : {}),
        });
      }, `Đã tạo agent ${handle}.`),
    [api, run],
  );
  const suspend = useCallback(
    (agent: SettingsAgent) => run(agent.id, async () => {
      await api.suspendSettingsAgent!(agent.id);
    }, `Đã tạm ngưng agent ${agent.handle}. Mọi mã của agent này bị từ chối xác thực ngay.`),
    [api, run],
  );
  const reactivate = useCallback(
    (agent: SettingsAgent) => run(agent.id, async () => {
      await api.reactivateSettingsAgent!(agent.id);
    }, `Đã kích hoạt lại agent ${agent.handle}.`),
    [api, run],
  );

  return {
    agents, total, loading, error, notice, busyId,
    load, loadMore, refreshLoaded, create, suspend, reactivate, stepUp,
  };
}
