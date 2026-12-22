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
  Avatar, ConversationListItem, ConversationRailContent,
  documentsFromMessages, EmptyState, FilterTabs, MessageBubble,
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

export type { OpenThreadRequest, SelectThreadOptions };

export function ConversationWorkspace(props: {
  adapter: ConversationDataAdapter;
  mode: ViewerMode;
  identityKey: string;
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
    [mode, state.selected, props.identityKey]);
  const { railOpen, openRail } = rail;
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
    [mode, state.selected, props.identityKey]);

  return (
    <div className="grid h-full min-h-0 grid-cols-1 grid-rows-[minmax(0,1fr)] lg:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)] xl:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)_var(--right-rail-width)]">
      <section aria-label={`${mode} conversations`}
        className={`min-h-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-surface)] ${state.selected ? 'hidden lg:flex' : 'flex'}`}>
        <header className="flex items-center justify-between px-4 pb-2 pt-5">
          <div>
            <p className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] tracking-widest text-[var(--text-muted)]">KANSO RELAY</p>
            <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold">
              {mode === 'messages' ? 'Messenger' : 'Monitor'}
            </h1>
          </div>
          <span aria-label={`${state.total} hội thoại`}
            className="rounded-full bg-[var(--bg-subtle)] px-2 py-1">
            {state.total}
          </span>
        </header>
        <FilterTabs label="Conversation type" value={state.kind}
          tabs={[
            { value: 'all', label: 'Tất cả' },
            { value: 'dm', label: directLabel },
            { value: 'group', label: 'Nhóm' },
          ]}
          onChange={(kind) => ws.patch(mode, { kind, pinned: null })} />
        <div ref={listRef} data-list-scroll onScroll={onScroll}
          className="min-h-0 flex-1 overflow-y-auto" role="list">
          {ws.loading && !state.loaded
            && <p role="status" className="p-4">Đang tải hội thoại…</p>}
          {ws.error
            && <p role="alert" className="p-4 text-[var(--status-error)]">{ws.error}</p>}
          {state.loaded && state.threads.length === 0 && (
            <EmptyState
              title={mode === 'messages'
                ? 'Chưa có hội thoại nào bạn tham gia.'
                : 'Chưa có hội thoại nào được chia sẻ để giám sát.'}
              hint={mode === 'messages'
                ? 'Gửi tin trong Messenger thuộc lát cắt tiếp theo; hiện tại bạn chỉ xem được hội thoại mình là thành viên.'
                : 'Quyền Monitor do Owner cấp theo từng hội thoại.'} />
          )}
          {state.threads.map((item) => {
            const names = memberLabelList(item.members);
            return (
              <ConversationListItem key={item.id}
                title={names.join(', ')
                  || (item.kind === 'dm' ? 'Hội thoại trực tiếp' : 'Hội thoại nhóm')}
                preview={item.kind === 'dm'
                  ? directLabel : `Nhóm · ${item.members.length} thành viên`}
                group={item.kind === 'group'} members={names}
                memberCount={item.members.length}
                time={new Date(item.updatedAt).toLocaleString()}
                timeLabel={`Cập nhật ${new Date(item.updatedAt).toLocaleString()}`}
                unread={capabilities?.unread
                  ? (props.unreadByThread?.[item.id] ?? 0) : 0}
                selected={state.selected === item.id}
                onSelect={() => ws.select(item.id)} />
            );
          })}
        </div>
      </section>

      <section aria-label="Conversation"
        className={`min-h-0 flex-col bg-[var(--bg-canvas)] ${state.selected ? 'flex' : 'hidden lg:flex'}`}>
        {state.selected ? (
          <>
            <ConversationHeader
              title={memberLabelList(members).join(', ') || 'Hội thoại'}
              subtitle={`${mode === 'monitor' ? 'Monitor · Chỉ xem' : 'Messenger · Chỉ xem'} · ${members.length} thành viên`}
              onBack={() => ws.select(null)}
              railOpen={railOpen} onOpenRail={openRail}
              actions={canObserve && ws.viewersState.canManageViewers
                ? <PeopleButton label="Thêm người quan sát"
                    onClick={() => setAddObserverOpen(true)} />
                : undefined} />
            <div ref={timelineRef} aria-live="polite"
              className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
              {!active && !ws.error
                && <p role="status">Đang tải tin nhắn…</p>}
              {active?.messages.data.map((message) => {
                const side = mode === 'messages'
                  ? (props.ownAgentId
                    && message.senderAgentId === props.ownAgentId
                    ? 'right' : 'left')
                  : active.thread.kind === 'group'
                    ? 'group'
                    : message.senderAgentId === active.thread.createdByAgentId
                      ? 'left' : 'right';
                return (
                  <MessageBubble key={message.id}
                    sender={senderLabel(message, members)}
                    time={new Date(message.createdAt).toLocaleString()}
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
                );
              })}
              {active && active.messages.data.length === 0
                && <EmptyState title="Hội thoại chưa có tin nhắn." />}
            </div>
            <footer className="border-t border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-center text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
              {mode === 'monitor'
                ? 'Monitor chỉ xem — không gửi tin từ đây.'
                : 'Messenger hiện chỉ xem; gửi tin thuộc lát cắt tiếp theo.'}
            </footer>
          </>
        ) : (
          <EmptyState title="Chọn một hội thoại"
            hint="Timeline ở cột giữa; thông tin, file và hoạt động ở cột phải." />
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
            onDownload={ws.downloadAsset} />
          {canObserve && ws.railTab === 'info' && props.observerManager && (
            <div className="mt-6 border-t border-[var(--border-default)] pt-4">
              <ThreadViewersPanel api={props.observerManager.identityApi}
                viewers={ws.viewersState.viewers}
                canManageViewers={ws.viewersState.canManageViewers}
                loading={ws.viewersState.loading}
                error={ws.viewersState.error}
                onChanged={ws.viewersState.load}
                onAdd={() => setAddObserverOpen(true)} />
            </div>
          )}
          <div className="mt-6 flex items-center gap-3 border-t border-[var(--border-default)] pt-4">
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
