import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  IdentityApi, SettingsAgent, SettingsAllowlistEntry,
  SystemSecurityStatus,
} from '@/lib/identity-api';
import { identityErrorMessage } from '@/lib/member-admin-api';
import { useStepUpCoordinator } from './use-step-up-coordinator';

const PAGE_SIZE = 50;

/**
 * State + actions for Settings > Bảo mật hệ thống (S3a/S3b,
 * Owner-only): directional allowlist with default-open
 * semantics, agent options for the add form, and the read-only
 * session-policy / kv_ fallback status. No fallback mutation
 * exists in this slice, so the hook exposes none.
 */
export function useSecurity(api: IdentityApi) {
  const [entries, setEntries] = useState<SettingsAllowlistEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [agents, setAgents] = useState<SettingsAgent[]>([]);
  const [status, setStatus] = useState<SystemSecurityStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const offsetRef = useRef(0);
  const stepUp = useStepUpCoordinator(
    api.stepUp ? (code, method) => api.stepUp!(code, method) : undefined);
  const { runWithStepUp } = stepUp;

  const load = useCallback(async () => {
    if (!api.listSettingsAllowlist || !api.getSystemSecurity ||
        !api.listSettingsAgents) {
      setError('Chỉ Owner mới xem được Bảo mật hệ thống.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [allowlist, agentPage, security] = await runWithStepUp(() =>
        Promise.all([
          api.listSettingsAllowlist!({ limit: PAGE_SIZE, offset: 0 }),
          api.listSettingsAgents!({ limit: 100, offset: 0 }),
          api.getSystemSecurity!(),
        ]));
      offsetRef.current = allowlist.data.length;
      setEntries(allowlist.data);
      setTotal(allowlist.total);
      setAgents(agentPage.data);
      setStatus(security);
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [api, runWithStepUp]);

  useEffect(() => { void load(); }, [load]);

  const loadMore = useCallback(async () => {
    if (!api.listSettingsAllowlist || busy) return;
    setBusy(true);
    try {
      const page = await runWithStepUp(() => api.listSettingsAllowlist!({
        limit: PAGE_SIZE, offset: offsetRef.current,
      }));
      offsetRef.current += page.data.length;
      setEntries((prev) => [...prev, ...page.data]);
      setTotal(page.total);
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [api, busy, runWithStepUp]);

  const add = useCallback(async (
    senderAgentId: string, recipientAgentId: string,
  ): Promise<boolean> => {
    if (!api.addSettingsAllowlist || busy) return false;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const entry = await runWithStepUp(() => api.addSettingsAllowlist!({
        senderAgentId, recipientAgentId,
      }));
      setNotice(entry.senderEntryCount === 1
        ? `${entry.senderHandle} giờ chỉ nhắn được cho agent trong ` +
          'danh sách cho phép (dòng đầu tiên đã đóng danh sách).'
        : `Đã cho phép ${entry.senderHandle} nhắn ${entry.recipientHandle}.`);
      await load();
      return true;
    } catch (err) {
      setError(identityErrorMessage(err));
      return false;
    } finally {
      setBusy(false);
    }
  }, [api, busy, load, runWithStepUp]);

  const remove = useCallback(async (
    entry: SettingsAllowlistEntry,
  ): Promise<boolean> => {
    if (!api.removeSettingsAllowlist || busy) return false;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await runWithStepUp(() =>
        api.removeSettingsAllowlist!(
          entry.senderAgentId, entry.recipientAgentId));
      setNotice(result.senderEntryCount === 0
        ? `Đã xoá dòng cuối của ${entry.senderHandle}: agent này giờ ` +
          'nhắn được mọi agent đang hoạt động (mặc định mở).'
        : `Đã xoá quyền ${entry.senderHandle} → ${entry.recipientHandle}.`);
      await load();
      return true;
    } catch (err) {
      setError(identityErrorMessage(err));
      return false;
    } finally {
      setBusy(false);
    }
  }, [api, busy, load, runWithStepUp]);

  return {
    entries, total, agents, status, loading, error, notice, busy,
    load, loadMore, add, remove, stepUp,
  };
}
