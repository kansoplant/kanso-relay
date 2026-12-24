import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  IdentityApi, SettingsAuditEntry, SettingsAuditFilters,
} from '@/lib/identity-api';
import { identityErrorMessage } from '@/lib/member-admin-api';
import { useStepUpCoordinator } from './use-step-up-coordinator';

const PAGE_SIZE = 50;

export type AuditFilterState = Required<Omit<
  SettingsAuditFilters, 'limit' | 'offset'>>;

export const EMPTY_AUDIT_FILTERS: AuditFilterState = {
  actor: '', action: '', targetType: '', targetId: '', from: '', to: '',
};

/**
 * State for Settings > Nhật ký kiểm toán (S3a, Owner + Admin):
 * exact-match filters only (no keyword in v1), newest first,
 * load-more pagination over the server's stable ordering.
 */
export function useAudit(api: IdentityApi) {
  const [rows, setRows] = useState<SettingsAuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [filters, setFilters] = useState<AuditFilterState>(
    EMPTY_AUDIT_FILTERS);
  const [applied, setApplied] = useState<AuditFilterState>(
    EMPTY_AUDIT_FILTERS);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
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

  const fetchPage = useCallback(async (
    active: AuditFilterState, offset: number,
  ) => {
    const query: SettingsAuditFilters = {
      limit: PAGE_SIZE, offset,
    };
    for (const key of [
      'actor', 'action', 'targetType', 'targetId',
    ] as const) {
      if (active[key].trim()) query[key] = active[key].trim();
    }
    // datetime-local values are local time; the API takes ISO.
    if (active.from) query.from = new Date(active.from).toISOString();
    if (active.to) query.to = new Date(active.to).toISOString();
    return runWithStepUp(() => api.listSettingsAudit!(query));
  }, [api, runWithStepUp]);

  const load = useCallback(async (active: AuditFilterState) => {
    if (!api.listSettingsAudit) {
      setError('Chỉ Chủ sở hữu và Quản trị mới đọc được Nhật ký kiểm toán.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const page = await fetchPage(active, 0);
      offsetRef.current = page.data.length;
      setRows(page.data);
      setTotal(page.total);
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [api, fetchPage]);

  useEffect(() => { void load(EMPTY_AUDIT_FILTERS); }, [load]);

  const applyFilters = useCallback(async () => {
    setApplied(filters);
    await load(filters);
  }, [filters, load]);

  const clearFilters = useCallback(async () => {
    setFilters(EMPTY_AUDIT_FILTERS);
    setApplied(EMPTY_AUDIT_FILTERS);
    await load(EMPTY_AUDIT_FILTERS);
  }, [load]);

  const loadMore = useCallback(async () => {
    if (!api.listSettingsAudit || busy) return;
    setBusy(true);
    try {
      const page = await fetchPage(applied, offsetRef.current);
      offsetRef.current += page.data.length;
      setRows((prev) => [...prev, ...page.data]);
      setTotal(page.total);
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [api, applied, busy, fetchPage]);

  const retry = useCallback(() => load(applied), [applied, load]);

  return {
    rows, total, filters, setFilters, loading, error, busy,
    applyFilters, clearFilters, loadMore, retry, stepUp,
  };
}
