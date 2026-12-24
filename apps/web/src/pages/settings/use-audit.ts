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
 * Applied server query: one time mode (preset Hôm nay/7/30
 * ngày, or advanced fields); the main action select is an
 * exact-match filter unless advanced action overrides it.
 * `range` is a UTC snapshot taken when the filter is applied
 * — never re-derived per page, or load-more past local
 * midnight would shift from/to while the offset stays and
 * skip/duplicate rows (Codex P2, PR #86). Every page and
 * step-up retry sends the identical snapshot.
 */
interface AppliedQuery {
  preset: AuditPreset | null;
  action: string;
  advanced: AuditAdvancedState;
  range: { from?: string; to?: string };
}

function snapshotRange(
  preset: AuditPreset | null, advanced: AuditAdvancedState,
): { from?: string; to?: string } {
  // Preset: half-open local range → UTC, `to` exclusive.
  // Advanced: local datetimes → ISO UTC, `to` exclusive.
  if (preset) return auditPresetRange(preset);
  const range: { from?: string; to?: string } = {};
  if (advanced.from) range.from = new Date(advanced.from).toISOString();
  if (advanced.to) range.to = new Date(advanced.to).toISOString();
  return range;
}

function makeQuery(
  preset: AuditPreset | null, action: string,
  advanced: AuditAdvancedState,
): AppliedQuery {
  return { preset, action, advanced, range: snapshotRange(preset, advanced) };
}

function defaultQuery(): AppliedQuery {
  return makeQuery('7d', '', EMPTY_AUDIT_ADVANCED);
}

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
  if (applied.range.from) query.from = applied.range.from;
  if (applied.range.to) query.to = applied.range.to;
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
  const [initialQuery] = useState<AppliedQuery>(defaultQuery);
  const [preset, setPreset] = useState<AuditPreset | null>(
    initialQuery.preset);
  const [action, setAction] = useState('');
  const [advanced, setAdvanced] = useState<AuditAdvancedState>(
    EMPTY_AUDIT_ADVANCED);
  const [applied, setApplied] = useState<AppliedQuery>(initialQuery);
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
    // A (re)applied filter restarts pagination from scratch:
    // rows from the previous range must never mix with pages
    // of the new snapshot.
    offsetRef.current = 0;
    setRows([]);
    setTotal(0);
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

  useEffect(() => { void load(initialQuery); }, [initialQuery, load]);

  /** Main filter change: applies immediately (preset/action). */
  const applyMain = useCallback(async (
    nextPreset: AuditPreset, nextAction: string,
  ) => {
    const next = makeQuery(
      nextPreset, nextAction, EMPTY_AUDIT_ADVANCED);
    setPreset(nextPreset);
    setAction(nextAction);
    setAdvanced(EMPTY_AUDIT_ADVANCED);
    setApplied(next);
    await load(next);
  }, [load]);

  /** Advanced panel submit: replaces the preset time mode. */
  const applyAdvanced = useCallback(async () => {
    const next = makeQuery(null, action, advanced);
    setPreset(null);
    setApplied(next);
    await load(next);
  }, [action, advanced, load]);

  const clearFilters = useCallback(async () => {
    const next = defaultQuery();
    setPreset(next.preset);
    setAction('');
    setAdvanced(EMPTY_AUDIT_ADVANCED);
    setApplied(next);
    await load(next);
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
