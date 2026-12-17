import { useEffect, useRef, useState } from 'react';
import type { MessagePart, ThreadDto, ViewerConversationDto, ViewerMode } from '@kanso-relay/shared';
import { useApi } from '@/lib/auth';
import { downloadViewerAsset, getViewerConversation, listViewerThreads } from '@/lib/viewer-api';
import { Avatar, ConversationListItem, EmptyState, FilterTabs, MessageBubble, RightRail, type RailTab } from '@/components/shared';
import { NavIcon } from '@/components/shared/nav-icons';
import { AssetLink } from '@/components/shared/asset-link';
import { NAV_ITEMS, type Route } from '@/lib/routes';
import { cn } from '@/lib/utils';

type Kind = 'all' | 'dm' | 'group';
interface ModeState { threads: ThreadDto[]; selected: string | null; kind: Kind; loaded: boolean }
const emptyMode = (): ModeState => ({ threads: [], selected: null, kind: 'all', loaded: false });

export function ViewerWorkspace({ agentId, handle, onLogout }: { agentId: string; handle: string; onLogout: () => void }) {
  const api = useApi();
  const [route, setRoute] = useState<Route>('messages');
  const mode: ViewerMode = route === 'monitor' ? 'monitor' : 'messages';
  const [byMode, setByMode] = useState<Record<ViewerMode, ModeState>>({
    messages: emptyMode(), monitor: emptyMode(),
  });
  const state = byMode[mode];
  const [conversation, setConversation] = useState<ViewerConversationDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [railTab, setRailTab] = useState<RailTab>('info');
  const [railOpen, setRailOpen] = useState(false);
  const listSeq = useRef(0);

  const patch = (m: ViewerMode, part: Partial<ModeState>) =>
    setByMode((prev) => ({ ...prev, [m]: { ...prev[m], ...part } }));

  useEffect(() => {
    if (route !== 'messages' && route !== 'monitor') return;
    const seq = ++listSeq.current;
    setLoading(true);
    listViewerThreads(api, mode, { kind: state.kind === 'all' ? undefined : state.kind })
      .then((page) => {
        if (seq !== listSeq.current) return;
        setByMode((prev) => ({
          ...prev,
          [mode]: {
            ...prev[mode], threads: page.data, loaded: true,
            selected: prev[mode].selected && page.data.some((t) => t.id === prev[mode].selected)
              ? prev[mode].selected : (page.data[0]?.id ?? null),
          },
        }));
        setError(null);
      })
      .catch((err: unknown) => {
        if (seq === listSeq.current) {
          setError(err instanceof Error ? err.message : 'Could not load conversations.');
        }
      })
      .finally(() => { if (seq === listSeq.current) setLoading(false); });
  }, [api, mode, state.kind, route]);

  useEffect(() => {
    setConversation(null); // no stale thread across selection/mode/grant scope
    if (!state.selected) return;
    let live = true;
    getViewerConversation(api, mode, state.selected)
      .then((result) => { if (live) { setConversation(result); setError(null); } })
      .catch((err: unknown) => {
        if (live) setError(err instanceof Error ? err.message : 'Could not load this conversation.');
      });
    return () => { live = false; };
  }, [api, mode, state.selected]);

  const thread = state.threads.find((t) => t.id === state.selected);
  const activeConversation = conversation?.thread.id === state.selected ? conversation : null;
  const members = thread?.members ?? activeConversation?.thread.members ?? [];
  const attachments = activeConversation?.messages.data.flatMap((m) =>
    m.parts.filter((p): p is Extract<MessagePart, { type: 'file' | 'image' }> =>
      p.type === 'file' || p.type === 'image')) ?? [];
  const directLabel = mode === 'monitor' ? 'Trực tiếp' : 'Cá nhân';
  const conversationRoute = route === 'messages' || route === 'monitor';

  return (
    <main aria-label="KANSO Relay conversations"
      className="grid h-dvh grid-cols-1 bg-[var(--bg-canvas)] text-[var(--text-primary)] md:grid-cols-[var(--sidebar-width)_minmax(0,1fr)]">
      <aside aria-label="Main navigation"
        className="hidden flex-col items-center border-r border-[var(--border-default)] bg-[var(--bg-surface)] py-4 md:flex">
        <div aria-hidden className="mb-6 grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]">K</div>
        <nav className="flex flex-col gap-1">
          {NAV_ITEMS.map((item) => (
            <button key={item.route} type="button" aria-label={item.label}
              aria-current={route === item.route ? 'page' : undefined}
              onClick={() => setRoute(item.route)}
              className={cn('flex min-h-14 w-16 flex-col items-center justify-center gap-1 rounded-[var(--radius-lg)] text-[var(--text-secondary)] [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)]',
                route === item.route && 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]')}>
              <NavIcon route={item.route} />
              <span className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)]">{item.label}</span>
            </button>
          ))}
        </nav>
        <button type="button" onClick={onLogout} aria-label="Sign out"
          className="mt-auto min-h-11 rounded-[var(--radius-md)] px-2 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">
          Sign out
        </button>
      </aside>

      {!conversationRoute ? (
        <section className="min-h-0 overflow-y-auto p-6">
          <h1 className="font-semibold">{NAV_ITEMS.find((n) => n.route === route)?.label}</h1>
          {route === 'profile' ? (
            <p className="mt-2">{handle} · Viewer · Bảo mật đăng nhập thuộc M9.</p>
          ) : (
            <EmptyState title="Chưa sẵn sàng"
              hint="Mục này thuộc lát M8.5 tiếp theo; chưa hiện dữ liệu giả." />
          )}
        </section>
      ) : (
        <div className="grid min-h-0 grid-cols-1 lg:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)] xl:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)_var(--right-rail-width)]">
          <section aria-label={`${mode} conversations`}
            className={`min-h-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-surface)] ${state.selected ? 'hidden lg:flex' : 'flex'}`}>
            <header className="flex items-center justify-between px-4 pb-2 pt-5">
              <div>
                <p className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] tracking-widest text-[var(--text-muted)]">KANSO RELAY</p>
                <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold">
                  {mode === 'messages' ? 'Messages' : 'Monitor'}
                </h1>
              </div>
              <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-1">{state.threads.length}</span>
            </header>
            <FilterTabs label="Conversation type" value={state.kind}
              tabs={[{ value: 'all', label: 'Tất cả' }, { value: 'dm', label: directLabel }, { value: 'group', label: 'Nhóm' }]}
              onChange={(kind) => patch(mode, { kind })} />
            <div className="min-h-0 flex-1 overflow-y-auto" role="list">
              {loading && !state.loaded && <p role="status" className="p-4">Loading conversations…</p>}
              {error && <p role="alert" className="p-4 text-[var(--status-error)]">{error}</p>}
              {state.loaded && state.threads.length === 0 && (
                <EmptyState title={mode === 'messages' ? 'No conversations yet.' : 'No conversations are shared with you.'} />
              )}
              {state.threads.map((item) => {
                const names = item.members.map((m) => m.agentHandle);
                return (
                  <ConversationListItem key={item.id}
                    title={names.join(', ') || (item.kind === 'dm' ? 'Direct conversation' : 'Group conversation')}
                    preview={item.kind === 'dm' ? directLabel : `Nhóm · ${item.members.length} thành viên`}
                    group={item.kind === 'group'} members={names} memberCount={item.members.length}
                    selected={state.selected === item.id}
                    onSelect={() => patch(mode, { selected: item.id })} />
                );
              })}
            </div>
          </section>

          <section aria-label="Conversation"
            className={`min-h-0 flex-col bg-[var(--bg-canvas)] ${state.selected ? 'flex' : 'hidden lg:flex'}`}>
            {state.selected ? (
              <>
                <header className="flex items-center gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3">
                  <button type="button" aria-label="Back to conversations" className="min-h-11 lg:hidden"
                    onClick={() => patch(mode, { selected: null })}>‹</button>
                  <div className="min-w-0 flex-1">
                    <h2 className="truncate font-semibold">{members.map((m) => m.agentHandle).join(', ') || 'Conversation'}</h2>
                    <p className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
                      {mode === 'monitor' ? 'Monitor · Chỉ xem' : 'Messages'} · {members.length} participants
                    </p>
                  </div>
                  <button type="button" aria-expanded={railOpen} aria-label="Conversation information"
                    className="min-h-11 xl:hidden" onClick={() => setRailOpen(true)}>Thông tin</button>
                </header>
                <div aria-live="polite" className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
                  {!activeConversation && !error && <p role="status">Loading messages…</p>}
                  {activeConversation?.messages.data.map((message) => {
                    const side = mode === 'messages'
                      ? (message.senderAgentId === agentId ? 'right' : 'left')
                      : activeConversation?.thread.kind === 'group'
                        ? 'group'
                        : message.senderAgentId === activeConversation?.thread.createdByAgentId ? 'left' : 'right';
                    return (
                      <MessageBubble key={message.id} sender={message.senderHandle}
                        time={new Date(message.createdAt).toLocaleString()} side={side}>
                        {message.contentError
                          ? <span>Message content unavailable.</span>
                          : message.parts.map((part, index) => part.type === 'text'
                            ? <p key={index}>{part.text}</p>
                            : part.type === 'data'
                              ? <pre key={index}>{JSON.stringify(part.data, null, 2)}</pre>
                              : <AssetLink key={index} part={part} onDownload={(id) => downloadViewerAsset(api, id)} />)}
                      </MessageBubble>
                    );
                  })}
                  {activeConversation && activeConversation.messages.data.length === 0 && (
                    <EmptyState title="No messages in this conversation." />
                  )}
                </div>
                <footer className="border-t border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-center text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
                  {mode === 'monitor' ? 'Monitoring is read-only' : 'This conversation is read-only'}
                </footer>
              </>
            ) : (
              <EmptyState title="Select a conversation" hint="Timeline ở cột giữa; thông tin, tài liệu và hoạt động ở cột phải." />
            )}
          </section>

          <div className={railOpen
            ? 'fixed inset-y-0 right-0 z-40 flex shadow-[var(--shadow-lg)] xl:static xl:shadow-none'
            : 'hidden xl:flex'}>
            <RightRail tab={railTab} onTabChange={setRailTab}>
              {railOpen && <button type="button" className="mb-2 min-h-11 xl:hidden" onClick={() => setRailOpen(false)}>Đóng</button>}
              {railTab === 'info' && (
                <ul className="flex flex-col gap-3">
                  {members.map((member) => (
                    <li key={member.agentId} className="flex items-center gap-3">
                      <Avatar name={member.agentHandle} size="sm" />
                      <span><strong className="block">{member.agentHandle}</strong>
                        <small className="text-[var(--text-muted)]">Agent</small></span>
                    </li>
                  ))}
                </ul>
              )}
              {railTab === 'documents' && (
                attachments.length
                  ? attachments.map((part) => (
                    <AssetLink key={part.assetId} part={part} onDownload={(id) => downloadViewerAsset(api, id)} />))
                  : <EmptyState title="No files in this conversation." />
              )}
              {railTab === 'activity' && <EmptyState title="Chưa có nguồn sự kiện Hoạt động"
                hint="Chỉ hiện sự kiện Relay thật; không suy diễn từ tin nhắn." />}
              <div className="mt-6 flex items-center gap-3 border-t border-[var(--border-default)] pt-4">
                <Avatar name={handle} size="sm" />
                <span><strong className="block">{handle}</strong>
                  <small className="text-[var(--text-muted)]">Viewer</small></span>
              </div>
            </RightRail>
          </div>
        </div>
      )}

      <nav aria-label="Chính" className="flex border-t border-[var(--border-default)] bg-[var(--bg-surface)] md:hidden">
        {(['messages', 'monitor', 'directory', 'notifications', 'profile'] as Route[]).map((r) => (
          <button key={r} type="button" aria-label={NAV_ITEMS.find((n) => n.route === r)?.label}
            aria-current={route === r ? 'page' : undefined} onClick={() => setRoute(r)}
            className={cn('flex min-h-14 flex-1 flex-col items-center justify-center gap-1 text-[var(--text-secondary)]',
              route === r && 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]')}>
            <NavIcon route={r} />
            <span className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)]">
              {NAV_ITEMS.find((n) => n.route === r)?.label}
            </span>
          </button>
        ))}
      </nav>
    </main>
  );
}
