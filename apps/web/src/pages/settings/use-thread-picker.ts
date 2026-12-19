import { useCallback, useEffect, useRef, useState } from 'react';
import { identityErrorMessage } from '@/lib/member-admin-api';
import type { IdentityApi, ThreadOption } from '@/lib/identity-api';
import type { StepUpCoordinator } from './use-step-up-coordinator';

export type PickerKind = 'all' | 'dm' | 'group';
const PAGE = 20;

/**
 * Server search/filter/pagination state for the thread picker.
 * Every load (initial, search/filter, load-more, retry) runs
 * through the shared Members step-up coordinator: a
 * `step_up_required` expiry parks the API call on the shared
 * StepUpDialog and retries it exactly once after the code, so a
 * parked load-more appends its page exactly once. The `seq`
 * guard still discards a parked page superseded by a newer load.
 */
export function useThreadPicker(
  api: IdentityApi, enabled: boolean, coordinator: StepUpCoordinator,
) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<PickerKind>('all');
  const [threads, setThreads] = useState<ThreadOption[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  // Stable callback, not the coordinator object (recreated per
  // render): depending on the object would reload on every render.
  const { runWithStepUp } = coordinator;

  const load = useCallback(async (nextOffset: number, append: boolean) => {
    if (!enabled || !api.listGrantThreads) return;
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const page = await runWithStepUp(() => api.listGrantThreads!({
        query: query.trim() || undefined, kind, limit: PAGE, offset: nextOffset,
      }));
      if (mine !== seq.current) return;
      setTotal(page.total);
      setOffset(nextOffset);
      setThreads((prev) => append ? [...prev, ...page.threads] : page.threads);
    } catch (err) {
      if (mine === seq.current) setError(identityErrorMessage(err));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [api, enabled, query, kind, runWithStepUp]);

  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => { void load(0, false); }, 250);
    return () => clearTimeout(timer);
  }, [enabled, load]);

  return {
    query, setQuery, kind, setKind, threads, total, loading, error,
    hasMore: threads.length < total,
    loadMore: () => load(offset + PAGE, true),
    retry: () => load(0, false),
  };
}
