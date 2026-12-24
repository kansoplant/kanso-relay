import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  IdentityApi, SettingsAgent, SettingsAllowlistEntry,
  SettingsAllowlistSenderCount, SystemSecurityStatus,
} from '@/lib/identity-api';
import { loadAllSettingsAgents } from '@/lib/identity-api';
import { identityErrorMessage } from '@/lib/member-admin-api';
import { useStepUpCoordinator } from './use-step-up-coordinator';

const PAGE_SIZE = 50;

/** Exact duplicate-pair verdict for one sender → recipient. */
export interface AllowlistPairCheck {
  key: string;
  status: 'checking' | 'duplicate' | 'clear' | 'error';
}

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
  // Exact per-sender counts from the backend aggregate — never
  // derived from the loaded page, so a sender whose rows sit
  // beyond the page still counts correctly and a sender absent
  // here truly has zero rows (default-open).
  const [senderCounts, setSenderCounts] =
    useState<SettingsAllowlistSenderCount[]>([]);
  const [pairCheck, setPairCheck] =
    useState<AllowlistPairCheck | null>(null);
  const pairSeqRef = useRef(0);
  const [agents, setAgents] = useState<SettingsAgent[]>([]);
  const [status, setStatus] = useState<SystemSecurityStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
    if (!api.listSettingsAllowlist || !api.getSystemSecurity ||
        !api.listSettingsAgents) {
      setError('Chỉ Chủ sở hữu mới xem được Bảo mật hệ thống.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [allowlist, allAgents, security] = await runWithStepUp(() =>
        Promise.all([
          api.listSettingsAllowlist!({ limit: PAGE_SIZE, offset: 0 }),
          loadAllSettingsAgents(api.listSettingsAgents!),
          api.getSystemSecurity!(),
        ]));
      offsetRef.current = allowlist.data.length;
      setEntries(allowlist.data);
      setTotal(allowlist.total);
      setSenderCounts(allowlist.senderCounts ?? []);
      setAgents(allAgents);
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
      if (page.senderCounts) setSenderCounts(page.senderCounts);
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [api, busy, runWithStepUp]);

  /**
   * Exact duplicate check for one pair via the sender+recipient
   * filter — the pair may sit beyond every loaded page, so the
   * loaded rows alone can never prove it absent. A sequence
   * guard drops verdicts for a selection already changed.
   */
  const checkPair = useCallback(async (
    senderAgentId: string, recipientAgentId: string,
  ) => {
    if (!api.listSettingsAllowlist) return;
    const key = `${senderAgentId}:${recipientAgentId}`;
    const seq = ++pairSeqRef.current;
    setPairCheck({ key, status: 'checking' });
    try {
      const page = await runWithStepUp(() => api.listSettingsAllowlist!({
        senderAgentId, recipientAgentId, limit: 1, offset: 0,
      }));
      if (pairSeqRef.current !== seq) return;
      setPairCheck({
        key, status: page.total > 0 ? 'duplicate' : 'clear',
      });
    } catch {
      if (pairSeqRef.current !== seq) return;
      setPairCheck({ key, status: 'error' });
    }
  }, [api, runWithStepUp]);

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
    entries, total, senderCounts, pairCheck, checkPair,
    agents, status, loading, error, notice, busy,
    load, loadMore, add, remove, stepUp,
  };
}
