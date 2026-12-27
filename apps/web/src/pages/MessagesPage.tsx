/**
 * Admin conversation screen: list + timeline + right rail,
 * metadata only (no message content). App keeps both modes
 * mounted; loads never clear existing rows.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { describeApiError, type RelayApiClient } from '@/lib/api';
import { useApiOptional } from '@/lib/auth';
import { Pagination, PAGE_SIZE } from '@/components/Pagination';
import {
  ConversationListItem, ConversationRailContent, EmptyState, FilterTabs,
  MessageBubble, type RailTab,
} from '@/components/shared';
import type { MessageDto, ThreadDto, ThreadKind } from '@kanso-relay/shared';
import { useThreadActivity } from '@/lib/use-thread-activity';
import { RailSlideover, useRailSlideover } from '@/components/shared/right-rail';
import { ConversationHeader } from '@/components/shared/conversation-header';
import { CHAT_TIMELINE_END_PADDING_CLASS, ReadOnlyChatFooter } from '@/components/shared/read-only-chat-footer';
import {
  formatClockTime, formatDateTimeShort, formatThreadTime,
} from '@/lib/format';
import { memberLabelList, memberPrincipalKey, senderLabel } from '@/lib/display-name';

export type ConversationMode = 'messages' | 'monitor';
type KindFilter = 'all' | ThreadKind;

function formatBytes(n: number): string {
  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`;
}
function threadTitle(thread: ThreadDto): string {
  return memberLabelList(thread.members).join(', ');
}

export interface MessagesPageProps {
  api?: RelayApiClient;
  mode?: ConversationMode;
  currentHandle?: string;
  /** Search/navigation request: open this thread (nonce re-triggers). */
  openThreadRequest?: { threadId: string; nonce: number } | null;
  /** Canonical URL selection (/messenger/<id>); undefined = local. */
  selectedThreadId?: string | null;
  onSelectThread?: (
    threadId: string | null, options: { replace?: boolean }) => void;
}

export function MessagesPage({ api: injectedApi, mode = 'messages', currentHandle, openThreadRequest, selectedThreadId, onSelectThread }: MessagesPageProps) {
  const sessionApi = useApiOptional();
  const api = injectedApi ?? sessionApi;
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [threads, setThreads] = useState<ThreadDto[]>([]);
  const [threadsTotal, setThreadsTotal] = useState(0);
  const [threadsOffset, setThreadsOffset] = useState(0);
  const [threadsState, setThreadsState] = useState<'loading' | 'error' | 'ok'>('loading');
  const [threadsError, setThreadsError] = useState('');
  const [selectedId, setSelectedIdState] = useState<string | null>(null);
  const setSelectedId = useCallback((id: string | null) => {
    setSelectedIdState(id);
    onSelectThread?.(id, {});
  }, [onSelectThread]);
  // Deep-link/Back-Forward: URL selection wins when controlled.
  useEffect(() => {
    if (selectedThreadId !== undefined) setSelectedIdState(selectedThreadId);
  }, [selectedThreadId]);
  // Search/deep-link thread may sit beyond any list page: fetch by id.
  const [openedThread, setOpenedThread] = useState<ThreadDto | null>(null);
  const selected = threads.find((t) => t.id === selectedId)
    ?? (openedThread?.id === selectedId ? openedThread : null);
  const [messages, setMessages] = useState<MessageDto[]>([]);
  const [messagesState, setMessagesState] = useState<'loading' | 'error' | 'ok'>('loading');
  const [messagesError, setMessagesError] = useState('');
  const [railTab, setRailTab] = useState<RailTab>('info');
  const rail = useRailSlideover([mode, selectedId]);
  const { openRail } = rail;
  const threadSeq = useRef(0);
  const messageSeq = useRef(0);
  const timelineRef = useRef<HTMLDivElement>(null);
  useEffect(() => { const el = timelineRef.current; if (el) el.scrollTop = el.scrollHeight; }, [messages, selectedId]);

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
      // Selection (incl. deep-link) is kept across list reloads.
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
  const handledRequest = useRef(0);
  useEffect(() => {
    if (!api || mode === 'monitor' || !openThreadRequest) return;
    if (handledRequest.current === openThreadRequest.nonce) return;
    handledRequest.current = openThreadRequest.nonce;
    const { threadId } = openThreadRequest;
    setKindFilter('all');
    // Direct open by id: no paging scan, no page cap.
    let live = true;
    api.getAdminThread(threadId)
      .then((thread) => { if (live) { setOpenedThread(thread); setSelectedId(thread.id); } })
      .catch((err: unknown) => {
        if (live) { setThreadsError(describeApiError(err)); setThreadsState('error'); }
      });
    return () => { live = false; };
  }, [api, mode, openThreadRequest]);
  useEffect(() => {
    setMessages([]);
    if (mode !== 'monitor' && selectedId) void loadMessages(selectedId);
  }, [loadMessages, selectedId, mode]);
  // Deep-link beyond loaded page: fetch by id; failure clears
  // selection + URL instead of leaking metadata.
  useEffect(() => {
    if (!api || mode === 'monitor' || !selectedId) return;
    if (threads.some((t) => t.id === selectedId)
      || openedThread?.id === selectedId) return;
    let live = true;
    api.getAdminThread(selectedId)
      .then((thread) => { if (live) setOpenedThread(thread); })
      .catch(() => {
        if (!live) return;
        setSelectedIdState(null);
        onSelectThread?.(null, { replace: true });
        setThreadsError('Hội thoại này không còn khả dụng với quyền hiện tại.');
        setThreadsState('error');
      });
    return () => { live = false; };
  }, [api, mode, selectedId, threads, openedThread, onSelectThread]);
  const { activity, activityState, activityError } = useThreadActivity(api, selectedId, mode !== 'monitor' && railTab === 'activity');
  if (!api) return <p className="p-6">Sign in to view messages.</p>;
  if (mode === 'monitor') {
    // Admin metadata != Monitor content authority (needs grant).
    return (
      <section aria-label="Monitor" className="grid h-full min-h-0 place-items-center p-6">
        <EmptyState title="Monitor cần quyền xem theo hội thoại"
          hint="Đăng nhập bằng viewer token đã được cấp quyền cho từng hội thoại. Quyền admin chỉ xem metadata, không thay thế Monitor grant." />
      </section>
    );
  }

  const title = 'Messenger';
  const directLabel = 'Cá nhân';
  const sideFor = (m: MessageDto): 'left' | 'right' | 'group' =>
    selected?.kind === 'group'
      ? 'group'
      : m.senderHandle === currentHandle ? 'right' : 'left';

  return (
    <section aria-label={title} data-conversation-surface className="grid h-full min-h-0 grid-cols-1 grid-rows-[minmax(0,1fr)] md:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)] xl:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)_var(--right-rail-width)]">
      <div className={`min-h-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-surface)] ${selected ? 'hidden md:flex' : 'flex'}`}>
        <header className="border-b border-[var(--border-default)] px-4 pb-3 pt-4"><div className="mb-3 flex items-center justify-between gap-2">
          <div>
            <p className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium uppercase tracking-wider text-[var(--text-secondary)]">KANSO RELAY</p>
            <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold">{title}</h1>
          </div>
          <span role="status" aria-label={`${threadsTotal} hội thoại`} className="hidden h-6 min-w-6 items-center justify-center rounded-full bg-[var(--action-primary)] px-2 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium tabular-nums text-[var(--text-inverse)] md:inline-flex">{threadsTotal}</span><span aria-hidden className="shrink-0 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium tabular-nums text-[var(--text-secondary)] md:hidden">{threadsTotal} hội thoại</span>
        </div>
          <FilterTabs label={`Lọc ${title}`} value={kindFilter}
            tabs={[{ value: 'all', label: 'Tất cả' }, { value: 'dm', label: directLabel }, { value: 'group', label: 'Nhóm' }]}
            onChange={(v) => { setKindFilter(v); setThreadsOffset(0); }} />
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {threadsState === 'loading' && threads.length === 0 && <p role="status" className="p-4">Đang tải hội thoại…</p>}
          {threadsState === 'error' && (
            <p role="alert" className="p-4 text-[var(--status-error)]">Could not load threads — {threadsError}</p>
          )}
          {threadsState === 'ok' && threads.length === 0 && (
            <EmptyState title="Chưa có hội thoại nào." hint="Hội thoại sẽ hiện ở đây khi có dữ liệu." />
          )}
          {threads.map((thread) => (
            <ConversationListItem key={thread.id}
              title={threadTitle(thread)}
              preview={`${thread.kind === 'group' ? 'Nhóm' : directLabel} · ${thread.members.length} thành viên`}
              time={formatThreadTime(thread.updatedAt)}
              timeLabel={`Cập nhật ${formatDateTimeShort(thread.updatedAt)}`}
              group={thread.kind === 'group'}
              members={memberLabelList(thread.members)}
              memberCount={thread.members.length}
              selected={selectedId === thread.id}
              onSelect={() => setSelectedId(thread.id)} />
          ))}
        </div>
        <Pagination total={threadsTotal} offset={threadsOffset} onPage={setThreadsOffset} />
      </div>

      <div className={`min-h-0 flex-col bg-[var(--bg-canvas)] ${selected ? 'flex' : 'hidden md:flex'}`}>
        {selected ? (
          <>
            <ConversationHeader title={threadTitle(selected)}
              subtitle={`${selected.members.length} thành viên · Chỉ xem thông tin tổng quan`}
              members={memberLabelList(selected.members)}
              group={selected.kind === 'group'}
              onBack={() => setSelectedId(null)}
              railOpen={rail.railOpen} onOpenRail={openRail} />
            <div ref={timelineRef} className={`flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-4 md:gap-4 md:px-6 md:pt-5 ${CHAT_TIMELINE_END_PADDING_CLASS}`}>
              {messagesState === 'loading' && messages.length === 0 && <p>Loading messages…</p>}
              {messagesState === 'error' && <p role="alert" className="text-[var(--status-error)]">Could not load messages — {messagesError}</p>}
              {messagesState === 'ok' && messages.length === 0 && <EmptyState title="No messages in this thread." />}
              {messages.filter((m) => m.threadId === selected.id).map((m) => (
                <MessageBubble key={m.id} sender={senderLabel(m, selected.members)} time={formatClockTime(m.createdAt)} side={sideFor(m)}>
                  {m.status} · {formatBytes(m.contentSizeBytes)}
                </MessageBubble>
              ))}
            </div>
            <ReadOnlyChatFooter mode="messages" />
          </>
        ) : (
          <EmptyState title="Chọn một hội thoại" hint="Chọn một hội thoại trong danh sách để xem." />
        )}
      </div>

      <RailSlideover rail={rail} tab={railTab}
        onTabChange={setRailTab}>
          <ConversationRailContent tab={railTab} thread={selected}
            sideLabels={selected?.kind !== 'group' && selected?.members.length === 2 && selected.members.some((m) => m.agentHandle === currentHandle)
              ? Object.fromEntries(selected.members.map((m) => [memberPrincipalKey(m), m.agentHandle === currentHandle ? 'Phải' : 'Trái'])) : {}}
            permission="Xem metadata — không xem nội dung" documents={null}
            activity={activity} activityState={activityState} activityError={activityError} />
      </RailSlideover>
    </section>
  );
}
