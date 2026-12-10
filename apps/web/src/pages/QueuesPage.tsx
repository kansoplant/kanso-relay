/**
 * Queues page (M4, Worker B).
 *
 * - System-wide depth: `GET /admin/queues`
 *   (totalPending / totalClaimed / totalDeadLetter + per-agent breakdown).
 * - Dead-letter list: `GET /admin/queues/dead-letter` (metadata only).
 * - Requeue: `POST /queue/requeue-expired` — returns expired leases to
 *   pending; entries past the attempt limit become dead-letter. The
 *   action needs an explicit inline confirmation (no silent bulk action).
 * - Auto-refresh by polling every `pollIntervalMs` (default 12 s).
 *   No WebSocket (ADR-0008); the page stops polling when unmounted.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { describeApiError, type RelayApiClient } from '@/lib/api';
import { useApiOptional } from '@/lib/auth';
import { Pagination, PAGE_SIZE } from '@/components/Pagination';
import type { QueueDepth, QueueEntryDto } from '@kanso-relay/shared';

/** Default auto-refresh interval (12 s — inside the 10–15 s M4 range). */
export const DEFAULT_QUEUE_POLL_MS = 12_000;

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export interface QueuesPageProps {
  /** Injected client (tests / embedding). Defaults to the session client. */
  api?: RelayApiClient;
  /** Auto-refresh interval in ms; 0 disables polling. */
  pollIntervalMs?: number;
}

export function QueuesPage({ api: injectedApi, pollIntervalMs = DEFAULT_QUEUE_POLL_MS }: QueuesPageProps) {
  const sessionApi = useApiOptional();
  const api = injectedApi ?? sessionApi;
  const [depth, setDepth] = useState<QueueDepth | null>(null);
  const [depthState, setDepthState] = useState<'loading' | 'error' | 'ok'>('loading');
  const [depthError, setDepthError] = useState('');
  const [deadLetter, setDeadLetter] = useState<QueueEntryDto[]>([]);
  const [deadTotal, setDeadTotal] = useState(0);
  const [deadOffset, setDeadOffset] = useState(0);
  const [deadState, setDeadState] = useState<'loading' | 'error' | 'ok'>('loading');
  const [deadError, setDeadError] = useState('');
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [confirmingRequeue, setConfirmingRequeue] = useState(false);
  const [requeueState, setRequeueState] = useState<'idle' | 'running' | 'error' | 'done'>('idle');
  const [requeueMessage, setRequeueMessage] = useState('');
  const mountedRef = useRef(true);
  // Whether each section has ever loaded successfully. Kept in refs (not
  // state) on purpose: the error branch of `load` needs to know, but
  // putting the loaded data itself (`depth`, `deadLetter`) in `load`'s
  // dependency list made every successful load recreate `load`, which
  // re-ran the polling effect and immediately re-fetched — a request
  // storm that burned the admin's whole 60 req/min budget in seconds
  // and 429'd the page (found by the M5 responsive check, 2026-12-08).
  const depthLoadedRef = useRef(false);
  const deadLoadedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!api) return;
    try {
      const [depthRes, deadRes] = await Promise.all([
        api.getQueueDepth(),
        api.listDeadLetter({ limit: PAGE_SIZE, offset: deadOffset }),
      ]);
      if (!mountedRef.current) return;
      setDepth(depthRes);
      setDepthState('ok');
      depthLoadedRef.current = true;
      setDeadLetter(deadRes.data);
      setDeadTotal(deadRes.total);
      setDeadOffset(deadRes.offset);
      setDeadState('ok');
      deadLoadedRef.current = true;
      setLastUpdated(new Date());
    } catch (err) {
      if (!mountedRef.current) return;
      const message = describeApiError(err);
      // The two calls fail together here (Promise.all); keep any data
      // already shown and only mark a section failed if it never loaded.
      if (!depthLoadedRef.current) {
        setDepthError(message);
        setDepthState('error');
      }
      if (!deadLoadedRef.current) {
        setDeadError(message);
        setDeadState('error');
      }
    }
  }, [api, deadOffset]);

  // Initial load + auto-refresh polling (no WebSocket, ADR-0008).
  useEffect(() => {
    void load();
    if (pollIntervalMs <= 0) return undefined;
    const timer = setInterval(() => {
      void load();
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [load, pollIntervalMs]);

  async function runRequeue() {
    if (!api) return;
    setConfirmingRequeue(false);
    setRequeueState('running');
    setRequeueMessage('');
    try {
      const result = await api.requeueExpired();
      setRequeueMessage(
        `Requeued ${result.requeued} expired ${result.requeued === 1 ? 'entry' : 'entries'}` +
          (result.deadLettered > 0
            ? `; ${result.deadLettered} moved to dead-letter.`
            : '.'),
      );
      setRequeueState('done');
      await load();
    } catch (err) {
      setRequeueMessage(describeApiError(err));
      setRequeueState('error');
    }
  }

  if (!api) {
    return <p className="text-sm text-neutral-500">Sign in to view queues.</p>;
  }

  return (
    <section aria-label="Queues" className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold tracking-tight">Queues</h2>
        <p className="text-xs text-neutral-500" aria-live="polite">
          {lastUpdated ? `Updated ${lastUpdated.toLocaleTimeString()}` : 'Loading…'}
          {pollIntervalMs > 0 ? ` · auto-refresh every ${pollIntervalMs / 1000}s` : ''}
        </p>
      </div>

      {depthState === 'loading' && <p className="text-sm text-neutral-500">Loading queue depth…</p>}
      {depthState === 'error' && (
        <p role="alert" className="text-sm text-red-600">
          Could not load queue depth — {depthError}
        </p>
      )}
      {depthState === 'ok' && depth && (
        <div className="grid grid-cols-3 gap-3">
          <div className="rounded-lg border border-neutral-200 bg-white p-4">
            <p className="text-xs uppercase text-neutral-500">Pending</p>
            <p className="mt-1 text-2xl font-semibold">{depth.totalPending}</p>
          </div>
          <div className="rounded-lg border border-neutral-200 bg-white p-4">
            <p className="text-xs uppercase text-neutral-500">Claimed</p>
            <p className="mt-1 text-2xl font-semibold">{depth.totalClaimed}</p>
          </div>
          <div className="rounded-lg border border-neutral-200 bg-white p-4">
            <p className="text-xs uppercase text-neutral-500">Dead-letter</p>
            <p className="mt-1 text-2xl font-semibold">{depth.totalDeadLetter}</p>
          </div>
        </div>
      )}

      {depthState === 'ok' && depth && depth.byAgent.length > 0 && (
        <div className="rounded-lg border border-neutral-200 bg-white p-4">
          <h3 className="text-sm font-semibold">Per agent</h3>
          <table className="mt-2 w-full text-left text-sm">
            <thead>
              <tr className="border-b border-neutral-200 text-xs uppercase text-neutral-500">
                <th className="py-2 pr-2 font-medium">Agent</th>
                <th className="py-2 pr-2 font-medium">Pending</th>
                <th className="py-2 pr-2 font-medium">Claimed</th>
                <th className="py-2 font-medium">Dead-letter</th>
              </tr>
            </thead>
            <tbody>
              {depth.byAgent.map((row) => (
                <tr key={row.agentId} className="border-b border-neutral-100 last:border-0">
                  <td className="py-2 pr-2 font-medium">{row.handle}</td>
                  <td className="py-2 pr-2">{row.pending}</td>
                  <td className="py-2 pr-2">{row.claimed}</td>
                  <td className="py-2">{row.deadLetter}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-neutral-200 bg-white p-4">
        <div className="flex-1">
          <h3 className="text-sm font-semibold">Requeue expired leases</h3>
          <p className="text-xs text-neutral-500">
            Returns claimed entries whose lease expired to pending. Entries
            past the attempt limit move to dead-letter.
          </p>
        </div>
        {confirmingRequeue ? (
          <div className="flex items-center gap-2">
            <span className="text-sm">Requeue expired entries now?</span>
            <Button variant="destructive" size="sm" onClick={runRequeue}>
              Confirm requeue
            </Button>
            <Button variant="outline" size="sm" onClick={() => setConfirmingRequeue(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button
            variant="outline"
            disabled={requeueState === 'running'}
            onClick={() => setConfirmingRequeue(true)}
          >
            {requeueState === 'running' ? 'Requeuing…' : 'Requeue expired'}
          </Button>
        )}
      </div>
      {requeueState === 'done' && (
        <p role="status" className="text-sm text-green-700">
          {requeueMessage}
        </p>
      )}
      {requeueState === 'error' && (
        <p role="alert" className="text-sm text-red-600">
          Requeue failed — {requeueMessage}
        </p>
      )}

      <div className="flex flex-col gap-4">
        <h3 className="text-base font-semibold">Dead-letter</h3>
        <p className="-mt-2 text-xs text-neutral-500">
          Metadata only — message content is not shown.
        </p>
        {deadState === 'loading' && <p className="text-sm text-neutral-500">Loading dead-letter…</p>}
        {deadState === 'error' && (
          <p role="alert" className="text-sm text-red-600">
            Could not load dead-letter — {deadError}
          </p>
        )}
        {deadState === 'ok' && deadLetter.length === 0 && (
          <p className="text-sm text-neutral-500">No dead-letter entries.</p>
        )}
        {deadState === 'ok' && deadLetter.length > 0 && (
          <>
            {/* The table's min content width (~360 px: 4 columns + px-4
                cells) exceeds a 360 px viewport's content box, so it
                scrolls inside its container — same pattern as the
                Security audit-log table. The page itself must never
                overflow. Found by the M5 responsive re-run, 2026-12-08:
                with rows present, the bare table pushed the Queues page
                to scrollWidth 372 at 360 px. */}
            <div className="overflow-x-auto rounded-lg border border-neutral-200 bg-white">
              <table className="w-full min-w-[520px] text-left text-sm">
              <thead>
                <tr className="border-b border-neutral-200 text-xs uppercase text-neutral-500">
                  <th className="px-4 py-2 font-medium">Recipient</th>
                  <th className="px-4 py-2 font-medium">Attempts</th>
                  <th className="px-4 py-2 font-medium">Last retry</th>
                  <th className="px-4 py-2 font-medium">Created</th>
                </tr>
              </thead>
              <tbody>
                {deadLetter.map((entry) => (
                  <tr key={entry.id} className="border-b border-neutral-100 last:border-0">
                    <td className="px-4 py-2 font-medium">{entry.recipientHandle}</td>
                    <td className="px-4 py-2">{entry.attemptCount}</td>
                    <td className="px-4 py-2 text-neutral-600">{formatTime(entry.nextRetryAt)}</td>
                    <td className="px-4 py-2 text-neutral-600">{formatTime(entry.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
              </table>
            </div>
            <Pagination total={deadTotal} offset={deadOffset} onPage={setDeadOffset} />
          </>
        )}
      </div>
    </section>
  );
}
