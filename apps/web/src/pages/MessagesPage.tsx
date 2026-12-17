/**
 * Conversation screen (M8.5 slice 2): list + timeline + right rail.
 * Messages = human participates; Monitor = read-only observation.
 * Metadata only in this admin-backed view — no message content.
 * List state is preserved across mode switches by App keeping both
 * instances mounted; loads never clear existing rows (no flash to 0).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { describeApiError, type RelayApiClient } from '@/lib/api';
import { useApiOptional } from '@/lib/auth';
import { Pagination, PAGE_SIZE } from '@/components/Pagination';
import {
  ConversationListItem, EmptyState, FilterTabs,
  MessageBubble, RightRail, type RailTab,
} from '@/components/shared';
import type { MessageDto, ThreadDto, ThreadKind } from '@kanso-relay/shared';

export type ConversationMode = 'messages' | 'monitor';
type KindFilter = 'all' | ThreadKind;

function formatBytes(n: number): string {
  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`;
}
function formatTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}
function threadTitle(thread: ThreadDto): string {
  return thread.members.map((m) => m.agentHandle).join(', ');
}

export interface MessagesPageProps {
  api?: RelayApiClient;
  mode?: ConversationMode;
  currentHandle?: string;
}

export function MessagesPage({ api: injectedApi, mode = 'messages', currentHandle }: MessagesPageProps) {
  const sessionApi = useApiOptional();
  const api = injectedApi ?? sessionApi;
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [threads, setThreads] = useState<ThreadDto[]>([]);
  const [threadsTotal, setThreadsTotal] = useState(0);
  const [threadsOffset, setThreadsOffset] = useState(0);
  const [threadsState, setThreadsState] = useState<'loading' | 'error' | 'ok'>('loading');
  const [threadsError, setThreadsError] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = threads.find((t) => t.id === selectedId) ?? null;
  const [messages, setMessages] = useState<MessageDto[]>([]);
  const [messagesState, setMessagesState] = useState<'loading' | 'error' | 'ok'>('loading');
  const [messagesError, setMessagesError] = useState('');
  const [railTab, setRailTab] = useState<RailTab>('info');
  const [railOpen, setRailOpen] = useState(false);
  const threadSeq = useRef(0);
  const messageSeq = useRef(0);

  const loadThreads = useCallback(async (offset: number, kind: KindFilter) => {
    if (!api) return;
    const seq = ++threadSeq.current;
    setThreadsState((s) => (s === 'ok' ? 'ok' : 'loading'));
    try {
      const page = await api.listAdminThreads({
        limit: PAGE_SIZE, offset, kind: kind === 'all' ? undefined : kind,
      });
      if (seq !== threadSeq.current) return; // stale response, keep current list
      setThreads(page.data);
      setThreadsTotal(page.total);
      setThreadsOffset(page.offset);
      setThreadsState('ok');
      setSelectedId((prev) =>
        prev && page.data.some((t) => t.id === prev) ? prev : prev);
    } catch (err) {
      if (seq !== threadSeq.current) return;
      setThreadsError(describeApiError(err));
      setThreadsState('error'); // existing rows stay visible
    }
  }, [api]);

  const loadMessages = useCallback(async (threadId: string) => {
    if (!api) return;
    const seq = ++messageSeq.current;
    setMessagesState((s) => (s === 'ok' ? 'ok' : 'loading'));
    try {
      const page = await api.listAdminThreadMessages(threadId, { limit: PAGE_SIZE, offset: 0 });
      if (seq !== messageSeq.current) return;
      setMessages(page.data);
      setMessagesState('ok');
    } catch (err) {
      if (seq !== messageSeq.current) return;
      setMessagesError(describeApiError(err));
      setMessagesState('error');
    }
  }, [api]);

  useEffect(() => {
    if (mode !== 'monitor') void loadThreads(threadsOffset, kindFilter);
  }, [loadThreads, threadsOffset, kindFilter, mode]);
  useEffect(() => {
    setMessages([]);
    if (mode !== 'monitor' && selectedId) void loadMessages(selectedId);
  }, [loadMessages, selectedId, mode]);

  if (!api) return <p className="p-6">Sign in to view messages.</p>;
  if (mode === 'monitor') {
    // Admin metadata authority is not Monitor content authority. Monitor
    // requires a viewer identity plus an active per-thread grant, so an
    // admin session must not list threads here via the admin endpoint.
    return (
      <section aria-label="Monitor" className="grid h-full min-h-0 place-items-center p-6">
        <EmptyState title="Monitor cần quyền xem theo hội thoại"
          hint="Đăng nhập bằng viewer token đã được cấp quyền cho từng hội thoại. Quyền admin chỉ xem metadata, không thay thế Monitor grant." />
      </section>
    );
  }

  const title = mode === 'monitor' ? 'Monitor' : 'Messages';
  const directLabel = mode === 'monitor' ? 'Trực tiếp' : 'Cá nhân';
  const sideFor = (m: MessageDto): 'left' | 'right' | 'group' => {
    if (!selected || selected.kind === 'group') return mode === 'monitor' ? 'group' : (m.senderHandle === currentHandle ? 'right' : 'left');
    if (mode === 'monitor') {
      return m.senderHandle === selected.members[0]?.agentHandle ? 'left' : 'right';
    }
    return m.senderHandle === currentHandle ? 'right' : 'left';
  };

  return (
    <section aria-label={title} className="grid h-full min-h-0 grid-cols-1 lg:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)] xl:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)_var(--right-rail-width)]">
      <div className={`min-h-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-surface)] ${selected ? 'hidden lg:flex' : 'flex'}`}>
        <header className="flex items-center justify-between px-4 pb-2 pt-5">
          <div>
            <p className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] tracking-widest text-[var(--text-muted)]">KANSO RELAY</p>
            <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold">{title}</h1>
          </div>
          <span aria-label={`${threadsTotal} hội thoại`} className="rounded-full bg-[var(--bg-subtle)] px-2 py-1 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)]">{threadsTotal}</span>
        </header>
        <FilterTabs label={`Lọc ${title}`} value={kindFilter}
          tabs={[{ value: 'all', label: 'Tất cả' }, { value: 'dm', label: directLabel }, { value: 'group', label: 'Nhóm' }]}
          onChange={(v) => { setKindFilter(v); setThreadsOffset(0); }} />
        <div className="min-h-0 flex-1 overflow-y-auto">
          {threadsState === 'loading' && threads.length === 0 && <p className="p-4">Loading threads…</p>}
          {threadsState === 'error' && (
            <p role="alert" className="p-4 text-[var(--status-error)]">Could not load threads — {threadsError}</p>
          )}
          {threadsState === 'ok' && threads.length === 0 && (
            <EmptyState title="No threads yet." hint="Hội thoại sẽ hiện ở đây khi có dữ liệu." />
          )}
          {threads.map((thread) => (
            <ConversationListItem key={thread.id}
              title={threadTitle(thread)}
              preview={`${thread.kind === 'group' ? 'Nhóm' : directLabel} · ${thread.members.length} thành viên`}
              time={formatTime(thread.updatedAt)}
              group={thread.kind === 'group'}
              members={thread.members.map((m) => m.agentHandle)}
              memberCount={thread.members.length}
              selected={selectedId === thread.id}
              onSelect={() => setSelectedId(thread.id)} />
          ))}
        </div>
        <Pagination total={threadsTotal} offset={threadsOffset} onPage={setThreadsOffset} />
      </div>

      <div className={`min-h-0 flex-col bg-[var(--bg-canvas)] ${selected ? 'flex' : 'hidden lg:flex'}`}>
        {selected ? (
          <>
            <header className="flex items-center gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3">
              <button type="button" className="min-h-11 lg:hidden" onClick={() => setSelectedId(null)}>‹</button>
              <div className="min-w-0 flex-1">
                <h2 className="truncate font-semibold">{threadTitle(selected)}</h2>
                <p className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
                  {mode === 'monitor' ? 'Monitor · Chỉ xem' : 'Messages'} · Metadata only — message content is not shown in the dashboard.
                </p>
              </div>
              <button type="button" className="min-h-11 xl:hidden" onClick={() => setRailOpen(true)}>Thông tin</button>
            </header>
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
              {messagesState === 'loading' && messages.length === 0 && <p>Loading messages…</p>}
              {messagesState === 'error' && <p role="alert" className="text-[var(--status-error)]">Could not load messages — {messagesError}</p>}
              {messagesState === 'ok' && messages.length === 0 && <EmptyState title="No messages in this thread." />}
              {messages.filter((m) => m.threadId === selected.id).map((m) => (
                <MessageBubble key={m.id} sender={m.senderHandle} time={formatTime(m.createdAt)} side={sideFor(m)}>
                  {m.status} · {formatBytes(m.contentSizeBytes)}
                </MessageBubble>
              ))}
            </div>
            {mode === 'monitor' && (
              <p className="border-t border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-center text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
                Monitoring is read-only
              </p>
            )}
          </>
        ) : (
          <EmptyState title="Chọn một hội thoại" hint="Timeline ở cột giữa; thông tin, tài liệu và hoạt động ở cột phải." />
        )}
      </div>

      <div className={railOpen
        ? 'fixed inset-y-0 right-0 z-40 flex shadow-[var(--shadow-lg)] xl:static xl:shadow-none'
        : 'hidden xl:flex'}>
        <RightRail tab={railTab} onTabChange={setRailTab}>
          {railOpen && (
            <button type="button" className="mb-2 min-h-11 xl:hidden" onClick={() => setRailOpen(false)}>Đóng</button>
          )}
          {!selected && <EmptyState title="Chưa chọn hội thoại" />}
          {selected && railTab === 'info' && (
            <ul className="flex flex-col gap-3">
              {selected.members.map((m) => (
                <li key={m.id} className="font-medium">{m.agentHandle}</li>
              ))}
            </ul>
          )}
          {selected && railTab === 'documents' && (
            <EmptyState title="Chưa có tài liệu" hint="Tài liệu theo hội thoại thuộc lát tiếp theo." />
          )}
          {selected && railTab === 'activity' && (
            <EmptyState title="Chưa có nguồn sự kiện Hoạt động"
              hint="Chỉ hiện sự kiện Relay thật khi backend Activity sẵn sàng; không suy diễn từ trạng thái tin nhắn." />
          )}
        </RightRail>
      </div>
    </section>
  );
}
