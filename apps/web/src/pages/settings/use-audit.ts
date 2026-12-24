import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  IdentityApi, SettingsAuditEntry, SettingsAuditFilters,
} from '@/lib/identity-api';
import { identityErrorMessage } from '@/lib/member-admin-api';
import { auditPresetRange, type AuditPreset } from './audit-helpers';
import { useStepUpCoordinator } from './use-step-up-coordinator';

const PAGE_SIZE = 50;

/** Advanced exact-match fields (opened on demand, plan mục 4). */
export interface AuditAdvancedState {
  actor: string;
  action: string;
  targetType: string;
  targetId: string;
  /** datetime-local, local time; sent as ISO UTC. */
  from: string;
  /** datetime-local, local time; EXCLUSIVE bound on the server. */
  to: string;
}

export const EMPTY_AUDIT_ADVANCED: AuditAdvancedState = {
  actor: '', action: '', targetType: '', targetId: '', from: '', to: '',
};

/**
 * The applied server query. Exactly one time mode is active:
 * a preset (Hôm nay/7/30 ngày, half-open local range derived
 * at fetch time) or the advanced fields. The main action
 * select is an exact-match server filter in both modes unless
 * the advanced action field overrides it.
 */
interface AppliedQuery {
  preset: AuditPreset | null;
  action: string;
  advanced: AuditAdvancedState;
}

const DEFAULT_QUERY: AppliedQuery = {
  preset: '7d', action: '', advanced: EMPTY_AUDIT_ADVANCED,
};

function toServerQuery(
  applied: AppliedQuery, offset: number,
): SettingsAuditFilters {
  const query: SettingsAuditFilters = { limit: PAGE_SIZE, offset };
  const { advanced } = applied;
  const action = advanced.action.trim() || applied.action;
  if (action) query.action = action;
  for (const key of ['actor', 'targetType', 'targetId'] as const) {
    if (advanced[key].trim()) query[key] = advanced[key].trim();
  }
  if (applied.preset) {
    // Half-open [local day start, next local day start) → UTC;
    // the server treats `to` as exclusive (created_at < to).
    const range = auditPresetRange(applied.preset);
    query.from = range.from;
    query.to = range.to;
  } else {
    // Advanced datetimes are local time; the API takes ISO UTC
    // and `to` stays an exclusive bound.
    if (advanced.from) query.from = new Date(advanced.from).toISOString();
    if (advanced.to) query.to = new Date(advanced.to).toISOString();
  }
  return query;
}

/**
 * State for Settings > Nhật ký kiểm toán (visual S3, plan
 * mục 4, Owner + Admin): compact main filter (client search
 * over loaded rows + exact action + time preset) and an
 * advanced panel for exact actor/action/target and specific
 * local datetimes. Server filters exact-match; newest first,
 * load-more pagination over the stable ordering.
 */
export function useAudit(api: IdentityApi) {
  const [rows, setRows] = useState<SettingsAuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [preset, setPreset] = useState<AuditPreset | null>(
    DEFAULT_QUERY.preset);
  const [action, setAction] = useState('');
  const [advanced, setAdvanced] = useState<AuditAdvancedState>(
    EMPTY_AUDIT_ADVANCED);
  const [applied, setApplied] = useState<AppliedQuery>(DEFAULT_QUERY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const offsetRef = useRef(0);
  const stepUp = useStepUpCoordinator(
    api.stepUp ? {
      stepUp: (code, method) => api.stepUp!(code, method),
      confirmSensitive: api.confirmSensitive
        ? (code, method, act, digest) =>
          api.confirmSensitive!(code, method, act, digest)
        : undefined,
    } : undefined);
  const { runWithStepUp } = stepUp;

  const fetchPage = useCallback(async (
    active: AppliedQuery, offset: number,
  ) => runWithStepUp(
    () => api.listSettingsAudit!(toServerQuery(active, offset))),
  [api, runWithStepUp]);

  const load = useCallback(async (active: AppliedQuery) => {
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

  useEffect(() => { void load(DEFAULT_QUERY); }, [load]);

  /** Main filter change: applies immediately (preset/action). */
  const applyMain = useCallback(async (
    nextPreset: AuditPreset, nextAction: string,
  ) => {
    const next: AppliedQuery = {
      preset: nextPreset, action: nextAction,
      advanced: EMPTY_AUDIT_ADVANCED,
    };
    setPreset(nextPreset);
    setAction(nextAction);
    setAdvanced(EMPTY_AUDIT_ADVANCED);
    setApplied(next);
    await load(next);
  }, [load]);

  /** Advanced panel submit: replaces the preset time mode. */
  const applyAdvanced = useCallback(async () => {
    const next: AppliedQuery = { preset: null, action, advanced };
    setPreset(null);
    setApplied(next);
    await load(next);
  }, [action, advanced, load]);

  const clearFilters = useCallback(async () => {
    setPreset(DEFAULT_QUERY.preset);
    setAction('');
    setAdvanced(EMPTY_AUDIT_ADVANCED);
    setApplied(DEFAULT_QUERY);
    await load(DEFAULT_QUERY);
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
    rows, total, preset, action, advanced, setAdvanced,
    loading, error, busy,
    applyMain, applyAdvanced, clearFilters, loadMore, retry, stepUp,
  };
}
