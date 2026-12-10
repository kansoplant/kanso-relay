/**
 * Messages page (M4, Worker B; admin thread scope M5/ADR-0013).
 *
 * - Thread list: `GET /admin/threads` (admin sees metadata of EVERY
 *   thread, no membership required) — the dashboard signs in with an
 *   admin token, so the membership-scoped `GET /threads` would hide
 *   threads the admin agent is not a member of.
 * - One thread: message history `GET /admin/threads/:id/messages`
 *   with a status filter.
 * - Metadata only: id, sender handle, status, content size, timestamps.
 *   Message content is NEVER shown here — there is no content-view
 *   button in M4 (break-glass inspection needs per-instance Owner
 *   approval and is not part of the dashboard).
 * - Sending a new message from the dashboard is NOT part of M4
 *   (view-only); no send form is rendered.
 */

import { useCallback, useEffect, useState } from 'react';
import { ApiError, describeApiError, type RelayApiClient } from '@/lib/api';
import { useApiOptional } from '@/lib/auth';
import { Pagination, PAGE_SIZE } from '@/components/Pagination';
import type {
  MessageDto,
  MessageStatus,
  ThreadDto,
  ThreadKind,
} from '@kanso-relay/shared';

const MESSAGE_STATUSES: MessageStatus[] = [
  'queued',
  'delivered',
  'acked',
  'expired',
  'dead_letter',
];

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KiB`;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

function threadLabel(thread: ThreadDto): string {
  const handles = thread.members.map((m) => m.agentHandle).join(', ');
  return thread.kind === 'dm' ? `DM — ${handles}` : `Group — ${handles}`;
}

export interface MessagesPageProps {
  /** Injected client (tests / embedding). Defaults to the session client. */
  api?: RelayApiClient;
}

export function MessagesPage({ api: injectedApi }: MessagesPageProps) {
  const sessionApi = useApiOptional();
  const api = injectedApi ?? sessionApi;
  const [kindFilter, setKindFilter] = useState<'all' | ThreadKind>('all');
  const [threads, setThreads] = useState<ThreadDto[]>([]);
  const [threadsTotal, setThreadsTotal] = useState(0);
  const [threadsOffset, setThreadsOffset] = useState(0);
  const [threadsState, setThreadsState] = useState<'loading' | 'error' | 'ok'>('loading');
  const [threadsError, setThreadsError] = useState('');

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = threads.find((t) => t.id === selectedId) ?? null;

  const [statusFilter, setStatusFilter] = useState<'all' | MessageStatus>('all');
  const [messages, setMessages] = useState<MessageDto[]>([]);
  const [messagesTotal, setMessagesTotal] = useState(0);
  const [messagesOffset, setMessagesOffset] = useState(0);
  const [messagesState, setMessagesState] = useState<'loading' | 'error' | 'ok'>('loading');
  const [messagesError, setMessagesError] = useState('');

  const loadThreads = useCallback(
    async (offset: number, kind: 'all' | ThreadKind) => {
      if (!api) return;
      setThreadsState('loading');
      try {
        const page = await api.listAdminThreads({
          limit: PAGE_SIZE,
          offset,
          kind: kind === 'all' ? undefined : kind,
        });
        setThreads(page.data);
        setThreadsTotal(page.total);
        setThreadsOffset(page.offset);
        setThreadsState('ok');
      } catch (err) {
        setThreadsError(describeApiError(err));
        setThreadsState('error');
      }
    },
    [api],
  );

  const loadMessages = useCallback(
    async (threadId: string, offset: number, status: 'all' | MessageStatus) => {
      if (!api) return;
      setMessagesState('loading');
      try {
        const page = await api.listAdminThreadMessages(threadId, {
          limit: PAGE_SIZE,
          offset,
          status: status === 'all' ? undefined : status,
        });
        setMessages(page.data);
        setMessagesTotal(page.total);
        setMessagesOffset(page.offset);
        setMessagesState('ok');
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          setMessagesError('Thread not found.');
        } else {
          setMessagesError(describeApiError(err));
        }
        setMessagesState('error');
      }
    },
    [api],
  );

  useEffect(() => {
    void loadThreads(threadsOffset, kindFilter);
  }, [loadThreads, threadsOffset, kindFilter]);

  useEffect(() => {
    if (!selectedId) return;
    void loadMessages(selectedId, messagesOffset, statusFilter);
  }, [loadMessages, selectedId, messagesOffset, statusFilter]);

  function selectThread(id: string) {
    setSelectedId(id);
    setMessagesOffset(0);
    setStatusFilter('all');
  }

  if (!api) {
    return <p className="text-sm text-neutral-500">Sign in to view messages.</p>;
  }

  return (
    <section aria-label="Messages" className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold tracking-tight">Messages</h2>
        <label className="flex items-center gap-2 text-sm">
          Thread type
          <select
            aria-label="Filter threads by type"
            value={kindFilter}
            onChange={(e) => {
              setKindFilter(e.target.value as 'all' | ThreadKind);
              setThreadsOffset(0);
              setSelectedId(null);
            }}
            className="rounded-md border border-neutral-300 px-2 py-1.5 text-sm"
          >
            <option value="all">All</option>
            <option value="dm">Direct messages</option>
            <option value="group">Groups</option>
          </select>
        </label>
      </div>

      {threadsState === 'loading' && <p className="text-sm text-neutral-500">Loading threads…</p>}
      {threadsState === 'error' && (
        <p role="alert" className="text-sm text-red-600">
          Could not load threads — {threadsError}
        </p>
      )}
      {threadsState === 'ok' && threads.length === 0 && (
        <p className="text-sm text-neutral-500">No threads yet.</p>
      )}
      {threadsState === 'ok' && threads.length > 0 && (
        <>
          <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 bg-white">
            {threads.map((thread) => (
              <li key={thread.id}>
                <button
                  type="button"
                  onClick={() => selectThread(thread.id)}
                  aria-pressed={selectedId === thread.id}
                  className={`flex w-full flex-col gap-0.5 px-4 py-3 text-left text-sm hover:bg-neutral-50 ${
                    selectedId === thread.id ? 'bg-neutral-100' : ''
                  }`}
                >
                  <span className="font-medium">{threadLabel(thread)}</span>
                  <span className="text-xs text-neutral-500">
                    {thread.kind} · {thread.members.length} member
                    {thread.members.length === 1 ? '' : 's'} · created{' '}
                    {formatTime(thread.createdAt)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <Pagination
            total={threadsTotal}
            offset={threadsOffset}
            onPage={setThreadsOffset}
          />
        </>
      )}

      {selected && (
        <div className="flex flex-col gap-4 rounded-lg border border-neutral-200 bg-white p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-base font-semibold">{threadLabel(selected)}</h3>
            <label className="flex items-center gap-2 text-sm">
              Status
              <select
                aria-label="Filter messages by status"
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value as 'all' | MessageStatus);
                  setMessagesOffset(0);
                }}
                className="rounded-md border border-neutral-300 px-2 py-1.5 text-sm"
              >
                <option value="all">All statuses</option>
                {MESSAGE_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="text-xs text-neutral-500">
            Metadata only — message content is not shown in the dashboard.
          </p>

          {messagesState === 'loading' && (
            <p className="text-sm text-neutral-500">Loading messages…</p>
          )}
          {messagesState === 'error' && (
            <p role="alert" className="text-sm text-red-600">
              Could not load messages — {messagesError}
            </p>
          )}
          {messagesState === 'ok' && messages.length === 0 && (
            <p className="text-sm text-neutral-500">
              No messages in this thread{statusFilter !== 'all' ? ` with status ${statusFilter}` : ''}.
            </p>
          )}
          {messagesState === 'ok' && messages.length > 0 && (
            <>
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-neutral-200 text-xs uppercase text-neutral-500">
                    <th className="py-2 pr-2 font-medium">Sender</th>
                    <th className="py-2 pr-2 font-medium">Status</th>
                    <th className="py-2 pr-2 font-medium">Size</th>
                    <th className="py-2 font-medium">Created</th>
                  </tr>
                </thead>
                <tbody>
                  {messages.map((m) => (
                    <tr key={m.id} className="border-b border-neutral-100 last:border-0">
                      <td className="py-2 pr-2 font-medium">{m.senderHandle}</td>
                      <td className="py-2 pr-2">
                        <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs">
                          {m.status}
                        </span>
                      </td>
                      <td className="py-2 pr-2 text-neutral-600">
                        {formatBytes(m.contentSizeBytes)}
                      </td>
                      <td className="py-2 text-neutral-600">{formatTime(m.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Pagination
                total={messagesTotal}
                offset={messagesOffset}
                onPage={setMessagesOffset}
              />
            </>
          )}
        </div>
      )}
    </section>
  );
}
