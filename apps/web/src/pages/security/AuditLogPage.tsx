import { useCallback, useEffect, useState } from 'react';
import type { AuditLogDto } from '@kanso-relay/shared';
import { Button } from '@/components/ui/button';
import {
  ApiError,
  type AuditLogQuery,
  type RelayApiClient,
} from '@/lib/api';
import { useApi } from '@/lib/auth';

export interface AuditLogPageProps {
  /** Injected client for tests; defaults to the session client. */
  client?: Pick<RelayApiClient, 'listAuditLogs'>;
}

const PAGE_LIMIT = 50;

const KNOWN_ACTIONS = [
  'agent.create',
  'agent.update',
  'agent.suspend',
  'token.issue',
  'token.rotate',
  'token.revoke',
  'thread.create',
  'thread.member_add',
  'thread.member_remove',
  'message.send',
  'message.purge',
  'message.inspect',
  'queue.claim',
  'queue.ack',
  'queue.dead_letter',
  'queue.requeue_expired',
  'allowlist.add',
  'allowlist.remove',
  'auth.failed',
] as const;

/**
 * Security — Audit log (rest.md §5.9).
 *
 * Metadata only: the API never returns message content or token
 * plaintext in audit records, and this page renders `metadata` as
 * opaque JSON — it must never be used to display content.
 */
export function AuditLogPage({ client }: AuditLogPageProps) {
  const api = client ?? useApi();
  const [logs, setLogs] = useState<AuditLogDto[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  const [targetType, setTargetType] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');

  const loadLogs = useCallback(
    async (query: AuditLogQuery) => {
      setLoading(true);
      setError(null);
      try {
        const page = await api.listAuditLogs({
          ...query,
          limit: PAGE_LIMIT,
        });
        setLogs(page.data);
        setTotal(page.total);
      } catch (err) {
        setError(
          err instanceof ApiError
            ? `${err.code}: ${err.message}`
            : 'Failed to load audit log.',
        );
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  const currentQuery = useCallback(
    (): AuditLogQuery => ({
      offset,
      actor: actor || undefined,
      action: action || undefined,
      targetType: targetType || undefined,
      from: from ? new Date(from).toISOString() : undefined,
      to: to ? new Date(to).toISOString() : undefined,
    }),
    [offset, actor, action, targetType, from, to],
  );

  useEffect(() => {
    void loadLogs(currentQuery());
  }, [loadLogs, currentQuery]);

  const applyFilters = (event: React.FormEvent) => {
    event.preventDefault();
    setOffset(0);
    void loadLogs({ ...currentQuery(), offset: 0 });
  };

  const canPrev = offset > 0;
  const canNext = offset + logs.length < total;

  return (
    <section aria-label="Audit log" className="flex flex-col gap-4">
      <div>
        <h2 className="text-lg font-semibold text-neutral-900">Audit log</h2>
        <p className="text-sm text-neutral-500">
          Metadata only — no message content, no token plaintext. Retained
          30 days.
        </p>
      </div>

      <form
        onSubmit={applyFilters}
        className="grid grid-cols-1 gap-3 rounded-lg border border-neutral-200 p-4 sm:grid-cols-2 lg:grid-cols-3"
      >
        <label className="flex flex-col gap-1 text-sm font-medium text-neutral-700">
          Actor (handle)
          <input
            aria-label="Filter by actor"
            type="text"
            placeholder="muse-hanah"
            className="rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
            value={actor}
            onChange={(event) => setActor(event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-neutral-700">
          Action
          <select
            aria-label="Filter by action"
            className="rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
            value={action}
            onChange={(event) => setAction(event.target.value)}
          >
            <option value="">All actions</option>
            {KNOWN_ACTIONS.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-neutral-700">
          Target type
          <input
            aria-label="Filter by target type"
            type="text"
            placeholder="token"
            className="rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
            value={targetType}
            onChange={(event) => setTargetType(event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-neutral-700">
          From
          <input
            aria-label="Filter from date"
            type="datetime-local"
            className="rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
            value={from}
            onChange={(event) => setFrom(event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium text-neutral-700">
          To
          <input
            aria-label="Filter to date"
            type="datetime-local"
            className="rounded-md border border-neutral-300 bg-white px-2 py-2 text-sm"
            value={to}
            onChange={(event) => setTo(event.target.value)}
          />
        </label>
        <div className="flex items-end">
          <Button type="submit">Apply filters</Button>
        </div>
      </form>

      {error && (
        <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </p>
      )}

      {loading ? (
        <p className="text-sm text-neutral-500">Loading audit log…</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-neutral-200">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="bg-neutral-50 text-neutral-600">
              <tr>
                <th className="px-3 py-2 font-medium">Time</th>
                <th className="px-3 py-2 font-medium">Actor</th>
                <th className="px-3 py-2 font-medium">Action</th>
                <th className="px-3 py-2 font-medium">Target</th>
                <th className="px-3 py-2 font-medium">Metadata</th>
              </tr>
            </thead>
            <tbody>
              {logs.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-3 py-4 text-center text-neutral-500">
                    No audit records match these filters.
                  </td>
                </tr>
              )}
              {logs.map((log) => (
                <tr key={log.id} className="border-t border-neutral-200 align-top">
                  <td className="whitespace-nowrap px-3 py-2 text-neutral-600">
                    {new Date(log.createdAt).toLocaleString()}
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">{log.actor}</td>
                  <td className="px-3 py-2 font-mono text-xs">{log.action}</td>
                  <td className="px-3 py-2">
                    <span className="text-neutral-600">{log.targetType ?? '—'}</span>{' '}
                    <span className="font-mono text-xs text-neutral-500">
                      {log.targetId ? `${log.targetId.slice(0, 8)}…` : ''}
                    </span>
                  </td>
                  <td className="max-w-xs break-words px-3 py-2 font-mono text-xs text-neutral-600">
                    {log.metadata ? JSON.stringify(log.metadata) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-neutral-500">
          Showing {logs.length} of {total} records (page size {PAGE_LIMIT}).
        </p>
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={!canPrev}
            onClick={() => setOffset(Math.max(0, offset - PAGE_LIMIT))}
          >
            Previous
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!canNext}
            onClick={() => setOffset(offset + PAGE_LIMIT)}
          >
            Next
          </Button>
        </div>
      </div>
    </section>
  );
}
