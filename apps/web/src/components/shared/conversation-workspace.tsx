/**
 * Shared conversation workspace (UI parity Phase 2): the same
 * list / FilterTabs / timeline / right rail for the kv_ viewer
 * token and the human cookie session. Entry paths differ only
 * in adapter + capabilities (access rights), never in which
 * columns, tabs or sorting exist. Capability false hides the
 * control entirely — no dead buttons.
 */
import { useEffect, useRef, useState } from 'react';
import type { ViewerMode } from '@kanso-relay/shared';
import type {
  ConversationDataAdapter, OwnerObserverManager,
} from '@/lib/conversation-adapter';
import { memberLabelList, senderLabel } from '@/lib/display-name';
import {
  Avatar, ConversationRailContent, documentsFromMessages,
  EmptyState, MessageBubble,
} from './index';
import { AttachmentCard } from './attachment-card';
import { ConversationHeader, PeopleButton } from './conversation-header';
import { RailSlideover, useRailSlideover } from './right-rail';
import { AddObserverDialog, ThreadViewersPanel } from './thread-viewers-panel';
import {
  useConversationWorkspace, type OpenThreadRequest,
  type SelectThreadOptions,
} from './use-conversation-workspace';
import { useListScroll } from './use-list-scroll';
import { ConversationListPane } from './conversation-list-pane';
import { memberSideLabels, timelineSide } from './conversation-side';
import { formatClockTime, formatDayLabel } from '@/lib/format';
import { filterThreadsByQuery } from './workspace-mode-state';

export type { OpenThreadRequest, SelectThreadOptions };

export function ConversationWorkspace(props: {
  adapter: ConversationDataAdapter;
  mode: ViewerMode;
  identityKey: string;
  accessKey?: string; // fingerprint; change clears content at once
  observerManager?: OwnerObserverManager | null;
  openRequest?: OpenThreadRequest | null;
  unreadByThread?: Record<string, number>;
  ownAgentId?: string | null;
  selfName: string;
  selfRole: string;
  onIdentityLost?: () => void;
  /** Canonical URL selection (/messenger/<id>, /monitor/<id>). */
  selectedThreadId?: string | null;
  onSelectThread?: (
    threadId: string | null, options: SelectThreadOptions) => void;
  onThreadUnavailable?: (threadId: string) => void;
}) {
  const { mode } = props;
  const ws = useConversationWorkspace(props);
  const { state, capabilities } = ws;
  const rail = useRailSlideover(
    [mode, state.selected, props.identityKey, props.accessKey]);
  const { railOpen, openRail, forceClose } = rail;
  // Metadata search, loaded scope only (M0.2): keyed by
  // mode/identity/context epoch, so it survives opening a thread
  // and coming back, but clears on mode, entry, identity or
  // access-loss change (security exception).
  const queryKey = `${mode}:${props.identityKey}:${props.accessKey ?? ''}:${ws.contextEpoch}`;
  const [queryState, setQueryState] = useState({ key: '', query: '' });
  // Drop the stored query as soon as the context key changes, so
  // switching mode/identity (or losing access) and coming back can
  // never resurrect a previous context's search text.
  if (queryState.key !== '' && queryState.key !== queryKey) {
    setQueryState({ key: '', query: '' });
  }
  const query = queryState.key === queryKey ? queryState.query : '';
  const setQuery = (next: string) =>
    setQueryState({ key: queryKey, query: next });
  // Search matches display label, display name and handle, so
  // "muse-peter" finds Peter even when the label is "Peter".
  const visibleThreads = filterThreadsByQuery(
    state.threads, query, (t) => [
      ...memberLabelList(t.members),
      ...t.members.flatMap((m) => [m.agentHandle,
        `@${m.agentHandle}`, m.agentDisplayName ?? '']),
    ]);
  const [addObserverOpen, setAddObserverOpen] = useState(false);
  const timelineRef = useRef<HTMLDivElement>(null);
  const { listRef, onScroll } = useListScroll(
    props.identityKey, mode, ws.contextEpoch, state.loaded);
  const active = ws.conversation?.thread.id === state.selected
    ? ws.conversation : null;
  const thread = state.threads.find((t) => t.id === state.selected);
  const members = thread?.members ?? active?.thread.members ?? [];
  const documents = active ? documentsFromMessages(
    active.messages.data.map((m) => ({
      ...m, senderLabel: senderLabel(m, members),
    }))) : [];
  const directLabel = mode === 'monitor' ? 'Trực tiếp' : 'Cá nhân';
  const canObserve = mode === 'monitor'
    && !!capabilities?.observerManagement && !!props.observerManager;

  useEffect(() => {
    const el = timelineRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [active, state.selected, mode]);

  useEffect(() => { setAddObserverOpen(false); },
    [mode, state.selected, props.identityKey, props.accessKey]);
  // Access loss (401/403/404/identity): close the slide-over and
  // nested dialog immediately — no exit animation, no focus
  // restore to a stale opener; content/URL clear in the hook.
  useEffect(() => {
    if (ws.contextEpoch > 0) {
      forceClose();
      setAddObserverOpen(false);
    }
  }, [ws.contextEpoch, forceClose]);

  return (
    <div data-conversation-surface
      className="grid h-full min-h-0 grid-cols-1 grid-rows-[minmax(0,1fr)] md:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)] xl:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)_var(--right-rail-width)]">
      <ConversationListPane mode={mode} directLabel={directLabel}
        threads={visibleThreads} threadCount={state.threads.length}
        total={state.total} kind={state.kind}
        onKind={(kind) => ws.patch(mode, { kind, pinned: null })}
        query={query} onQuery={setQuery} loading={ws.loading}
        error={ws.error} loaded={state.loaded}
        selected={state.selected} onSelect={(id) => ws.select(id)}
        canUnread={!!capabilities?.unread}
        unreadByThread={props.unreadByThread}
        listRef={listRef} onScroll={onScroll} />
      <section aria-label="Conversation"
        className={`min-h-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-canvas)] ${state.selected ? 'flex' : 'hidden md:flex'}`}>
        {state.selected ? (
          <>
            <ConversationHeader
              title={memberLabelList(members).join(', ') || 'Hội thoại'}
              subtitle={`${(thread?.kind ?? active?.thread.kind) === 'group' ? 'Nhóm' : directLabel} · ${members.length} thành viên`}
              readOnly={mode === 'monitor'}
              members={memberLabelList(members)}
              group={thread?.kind === 'group'
                || active?.thread.kind === 'group'}
              onBack={() => ws.select(null)}
              railOpen={railOpen} onOpenRail={openRail}
              actions={canObserve && ws.viewersState.canManageViewers
                ? <PeopleButton label="Thêm người quan sát"
                    onClick={() => setAddObserverOpen(true)} />
                : undefined} />
            <div ref={timelineRef} aria-live="polite"
              className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 md:gap-4 md:px-6 md:py-5">
              {!active && !ws.error
                && <p role="status">Đang tải tin nhắn…</p>}
              {active?.messages.data.map((message, index) => {
                const side = timelineSide({
                  mode, kind: active.thread.kind,
                  createdByAgentId: active.thread.createdByAgentId,
                  ownAgentId: props.ownAgentId,
                  senderAgentId: message.senderAgentId,
                });
                const day = formatDayLabel(message.createdAt);
                const prevDay = index > 0
                  ? formatDayLabel(
                    active.messages.data[index - 1].createdAt) : null;
                return (
                  <div key={message.id} className="contents">
                  {day !== prevDay && (
                    <p className="mx-auto my-1 rounded-full border border-[var(--border-default)] bg-[var(--message-system)] px-3 py-1 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium text-[var(--text-secondary)]">
                      {day}
                    </p>
                  )}
                  <MessageBubble
                    sender={senderLabel(message, members)}
                    time={formatClockTime(message.createdAt)}
                    showSender={!(mode === 'messages' && side === 'right')}
                    side={side}>
                    {message.contentError
                      ? <span>Nội dung tin nhắn không khả dụng.</span>
                      : message.parts.map((part, index) => part.type === 'text'
                        ? <p key={index}>{part.text}</p>
                        : part.type === 'data'
                          ? <pre key={index}>{JSON.stringify(part.data, null, 2)}</pre>
                          : <AttachmentCard
                              key={`${state.selected}:${message.id}:${index}`}
                              part={part} onDownload={ws.downloadAsset} />)}
                  </MessageBubble>
                  </div>
                );
              })}
              {active && active.messages.data.length === 0
                && <EmptyState title="Hội thoại chưa có tin nhắn." />}
            </div>
            <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-5">
              <span className="flex items-center gap-2 text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
                {mode === 'monitor' && (
                  <svg aria-hidden viewBox="0 0 24 24" className="size-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>
                )}
                {mode === 'monitor'
                  ? 'Chế độ Chỉ xem — Monitor chỉ hiển thị hội thoại giữa các agent được cấp quyền.'
                  : 'Bạn đang xem hội thoại này. Hiện chưa gửi tin được từ đây.'}
              </span>
            </footer>
          </>
        ) : (
          <EmptyState title="Chọn một hội thoại"
            hint="Chọn một hội thoại trong danh sách để xem tin nhắn." />
        )}
      </section>

      <RailSlideover rail={rail} tab={ws.railTab}
        onTabChange={ws.setRailTab}>
          <ConversationRailContent tab={ws.railTab}
            thread={active?.thread ?? thread ?? null}
            permission={mode === 'monitor'
              ? 'Chỉ xem · Được cấp Monitor' : 'Tham gia · Chỉ xem'}
            documents={documents}
            activity={ws.activity} activityState={ws.activityState}
            activityError={ws.activityError}
            sideLabels={memberSideLabels({ mode,
              kind: (active?.thread ?? thread)?.kind ?? 'dm',
              createdByAgentId: (active?.thread ?? thread)?.createdByAgentId,
              ownAgentId: props.ownAgentId,
              memberAgentIds: members.map((m) => m.agentId) })}
            onDownload={ws.downloadAsset} />
          {canObserve && ws.railTab === 'info' && props.observerManager && (
            <div className="mx-5 border-t border-[var(--border-default)] py-4">
              <ThreadViewersPanel api={props.observerManager.identityApi}
                viewers={ws.viewersState.viewers}
                canManageViewers={ws.viewersState.canManageViewers}
                loading={ws.viewersState.loading}
                error={ws.viewersState.error}
                onChanged={ws.viewersState.load}
                onAdd={() => setAddObserverOpen(true)} />
            </div>
          )}
          <div className="mx-5 flex items-center gap-3 border-t border-[var(--border-default)] py-4">
            <Avatar name={props.selfName} size="sm" />
            <span>
              <strong className="block">{props.selfName}</strong>
              <small className="text-[var(--text-muted)]">{props.selfRole}</small>
            </span>
          </div>
      </RailSlideover>

      {canObserve && props.observerManager && state.selected && (
        <AddObserverDialog api={props.observerManager.identityApi}
          open={addObserverOpen} threadId={state.selected}
          threadTitle={memberLabelList(members).join(', ') || 'Hội thoại'}
          viewers={ws.viewersState.viewers}
          onClose={() => setAddObserverOpen(false)}
          onChanged={ws.viewersState.load} />
      )}
    </div>
  );
}
