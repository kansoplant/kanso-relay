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
  ConversationDataAdapter, OwnerNewConversationManager, OwnerObserverManager,
} from '@/lib/conversation-adapter';
import { memberLabelList, memberPrincipalKey, senderLabel, threadNameTitle } from '@/lib/display-name';
import {
  activityForMode, Avatar, ConversationRailContent, DispositionLabels,
  documentsFromMessages, EmptyState, MessageBubble } from './index';
import { decisionChromeForMessage, MessageParts } from './message-parts';
import { ConversationHeader, PeopleButton } from './conversation-header';
import { RailSlideover, useRailSlideover } from './right-rail';
import { AddObserverDialog, ThreadViewersPanel } from './thread-viewers-panel';
import {
  useConversationWorkspace, type OpenThreadRequest, type SelectThreadOptions,
} from './use-conversation-workspace';
import { useListScroll } from './use-list-scroll';
import { ConversationListPane } from './conversation-list-pane';
import { CHAT_TIMELINE_END_PADDING_CLASS } from './read-only-chat-footer';
import { COMPOSER_TIMELINE_END_PADDING_CLASS } from './message-composer';
import { canCompose, ConversationFooter } from './conversation-footer';
import { useWorkspaceSearch } from './use-workspace-search';
import { memberSideLabels, senderPrincipalKey, timelineSide } from './conversation-side';
import { formatClockTime, formatDayLabel } from '@/lib/format';
import { filterThreadsByQuery, isCurrentList } from './workspace-mode-state';
import { NewConversationControl } from './new-conversation-control';

export type { OpenThreadRequest, SelectThreadOptions };

export function ConversationWorkspace(props: {
  adapter: ConversationDataAdapter;
  mode: ViewerMode;
  identityKey: string;
  accessKey?: string; // fingerprint; change clears content at once
  observerManager?: OwnerObserverManager | null;
  /** Owner-only new conversation (v0.1); absent = no entry. */
  newConversationManager?: OwnerNewConversationManager | null;
  openRequest?: OpenThreadRequest | null;
  unreadByThread?: Record<string, number>;
  ownAgentId?: string | null;
  ownUserId?: string | null; // own human principal; Monitor ignores it
  selfName: string; selfRole: string;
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
  const rail = useRailSlideover([mode, state.selected, props.identityKey, props.accessKey]);
  const { railOpen, openRail, forceClose } = rail;
  // Metadata search (loaded scope only): clears on mode, entry,
  // identity or access-loss change — see use-workspace-search.
  const { query, setQuery } = useWorkspaceSearch(`${mode}:${props.identityKey}:${props.accessKey ?? ''}:${ws.contextEpoch}`);
  // Search matches label, display name, job title and handle,
  // so "muse-peter" finds Peter even when the label is "Peter".
  // Stale-kind guard: pane hides previous-kind rows/total while
  // loading; old threads stay in state for selection/timeline.
  const currentList = isCurrentList(state);
  const visibleThreads = filterThreadsByQuery(
    currentList ? state.threads : [], query, (t) => [
      ...memberLabelList(t.members),
      ...t.members.flatMap((m) => [m.principal?.handle ?? m.agentHandle ?? '',
        m.principal?.displayName ?? '', m.agentDisplayName ?? '',
        m.agentTitle ?? '']),
    ]);
  const [addObserverOpen, setAddObserverOpen] = useState(false);
  const timelineRef = useRef<HTMLDivElement>(null);
  const { listRef, onScroll } = useListScroll(props.identityKey, mode, ws.contextEpoch, state.loaded);
  const active = ws.conversation?.thread.id === state.selected ? ws.conversation : null;
  const thread = state.threads.find((t) => t.id === state.selected);
  const members = thread?.members ?? active?.thread.members ?? [];
  const documents = active ? documentsFromMessages(active.messages.data.map((m) => ({ ...m, senderLabel: senderLabel(m, members) }))) : [];
  const directLabel = mode === 'monitor' ? 'Trực tiếp' : 'Cá nhân'; const canObserve = mode === 'monitor' && !!capabilities?.observerManagement
    && !!props.observerManager;
  const visibleActivity = activityForMode(ws.activity, mode === 'monitor');
  const threadKind = thread?.kind ?? active?.thread.kind ?? 'dm';
  const nameOwnAgentId = mode === 'messages' ? props.ownAgentId : null;
  const nameOwnUserId = mode === 'messages' ? props.ownUserId : null;
  const heading = threadNameTitle(members, threadKind, nameOwnAgentId, nameOwnUserId);
  const composing = canCompose({ mode, capabilities, adapter: props.adapter });
  useEffect(() => {
    const el = timelineRef.current; if (el) el.scrollTop = el.scrollHeight;
  }, [active, state.selected, mode]);

  useEffect(() => { setAddObserverOpen(false); }, [mode, state.selected, props.identityKey, props.accessKey]);
  // Access loss (401/403/404/identity): close the slide-over and
  // nested dialog immediately — no exit animation, no focus
  // restore to a stale opener; content/URL clear in the hook.
  useEffect(() => {
    if (ws.contextEpoch > 0) { forceClose(); setAddObserverOpen(false); }
  }, [ws.contextEpoch, forceClose]);

  return (
    <div data-conversation-surface
      className="grid h-full min-h-0 grid-cols-1 grid-rows-[minmax(0,1fr)] md:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)] xl:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)_var(--right-rail-width)]">
      <ConversationListPane mode={mode} directLabel={directLabel}
        threads={visibleThreads} kind={state.kind}
        total={currentList ? state.total : null}
        onKind={(kind) => ws.patch(mode, { kind, pinned: null })}
        query={query} onQuery={setQuery} loading={ws.loading}
        error={ws.error} loaded={currentList}
        selected={state.selected} onSelect={(id) => ws.select(id)}
        canUnread={!!capabilities?.unread} ownAgentId={nameOwnAgentId}
        ownUserId={nameOwnUserId} unreadByThread={props.unreadByThread}
        listRef={listRef} onScroll={onScroll}
        headerAction={mode === 'messages' && capabilities?.canCreateConversation && props.newConversationManager ? (
          <NewConversationControl key={`${mode}:${props.identityKey}:${props.accessKey ?? ''}:${ws.contextEpoch}`}
            manager={props.newConversationManager} selectedThreadId={state.selected}
            onCreated={(thread) => { setQuery(''); ws.patch(mode, { kind: 'all' }); ws.select(thread.id); ws.refreshThreadList(); }} />
        ) : undefined} />
      <section aria-label="Conversation"
        className={`min-h-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-canvas)] ${state.selected ? 'flex' : 'hidden md:flex'}`}>
        {state.selected ? (
          <>
            <ConversationHeader
              title={heading.name || 'Hội thoại'}
              agentTitle={heading.title}
              subtitle={`${threadKind === 'group' ? 'Nhóm' : directLabel} · ${members.length} thành viên`}
              readOnly={mode === 'monitor'}
              members={heading.memberNames}
              group={threadKind === 'group'}
              onBack={() => ws.select(null)}
              railOpen={railOpen} onOpenRail={openRail}
              actions={canObserve && ws.viewersState.canManageViewers
                ? <PeopleButton label="Thêm người quan sát"
                    onClick={() => setAddObserverOpen(true)} />
                : undefined} />
            <div ref={timelineRef} aria-live="polite"
              className={`flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-4 md:gap-4 md:px-6 md:pt-5 ${composing ? COMPOSER_TIMELINE_END_PADDING_CLASS : CHAT_TIMELINE_END_PADDING_CLASS}`}>
              {!active && !ws.error
                && <p role="status">Đang tải tin nhắn…</p>}
              {active?.messages.data.map((message, index) => {
                const side = timelineSide({
                  mode, kind: active.thread.kind,
                  createdByAgentId: active.thread.createdByAgentId,
                  createdByUserId: active.thread.createdBy?.userId,
                  ownAgentId: props.ownAgentId,
                  ownUserId: props.ownUserId,
                  senderPrincipalKey: senderPrincipalKey(message),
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
                  <MessageBubble chrome={decisionChromeForMessage(message)}
                    sender={senderLabel(message, members)}
                    time={formatClockTime(message.createdAt)}
                    meta={mode === 'monitor' && message.dispositions?.length
                      ? <DispositionLabels dispositions={message.dispositions}
                          senderName={senderLabel(message, members)} members={members}
                          align={side === 'right' ? 'end' : 'start'} />
                      : undefined}
                    showSender={!(mode === 'messages' && side === 'right')}
                    side={side}>
                    <MessageParts threadId={active.thread.id} message={message}
                      onDownload={ws.downloadAsset}
                      resolveDecision={props.adapter.resolveDecision}
                      cancelDecision={mode === 'messages' ? props.adapter.cancelDecision : undefined}
                      onDecisionChanged={ws.refreshConversation}
                      onAccessLost={(err) => ws.handleFailure(err, state.selected ?? undefined)} />
                  </MessageBubble>
                  </div>
                );
              })}
              {active && active.messages.data.length === 0
                && <EmptyState title="Hội thoại chưa có tin nhắn." />}
            </div>
            <ConversationFooter mode={mode} capabilities={capabilities}
              adapter={props.adapter} threadId={state.selected}
              contextKey={`${props.identityKey}:${props.accessKey ?? ''}:${ws.contextEpoch}`}
              threadTitle={heading.name || 'hội thoại này'}
              onSent={ws.refreshConversation}
              onAccessLost={(err) => ws.handleFailure(err, state.selected ?? undefined)} />
          </>
        ) : (
          <EmptyState title="Chọn một hội thoại"
            hint="Chọn một hội thoại trong danh sách để xem tin nhắn." />
        )}
      </section>

      <RailSlideover rail={rail} tab={ws.railTab}
        onTabChange={ws.setRailTab}>
          <ConversationRailContent tab={ws.railTab}
            key={`${mode}:${props.identityKey}:${props.accessKey ?? ''}:${ws.contextEpoch}:${state.selected ?? ''}`}
            thread={active?.thread ?? thread ?? null}
            permission={mode === 'monitor' ? 'Chỉ xem · Được cấp Monitor'
              : composing ? 'Tham gia · Gửi được' : 'Tham gia · Chỉ xem'}
            documents={documents} documentsState={ws.conversationState}
            activity={visibleActivity}
            activityState={ws.activityState}
            activityError={ws.activityError}
            sideLabels={memberSideLabels({ mode,
              kind: (active?.thread ?? thread)?.kind ?? 'dm',
              createdByAgentId: (active?.thread ?? thread)?.createdByAgentId,
              createdByUserId: (active?.thread ?? thread)?.createdBy?.userId,
              ownAgentId: props.ownAgentId, ownUserId: props.ownUserId,
              memberPrincipalKeys: members.map(memberPrincipalKey) })}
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
          {(active?.thread ?? thread) && (
          <div className="mx-5 flex items-center gap-3 border-t border-[var(--border-default)] py-4">
            <Avatar name={props.selfName} size="sm" />
            <span>
              <strong className="block">{props.selfName}</strong>
              <small className="text-[var(--text-muted)]">{props.selfRole}</small>
            </span>
          </div>
          )}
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
