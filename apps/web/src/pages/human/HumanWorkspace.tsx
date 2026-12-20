/**
 * Human workspace (M9 Slice 4): cookie-session Messages/Monitor
 * over /human/*, landing + nav from the server routing capability.
 * Messages is read-only in this slice (sending is Slice 5) and
 * says so honestly when empty; Monitor is read-only with the
 * Owner agent–agent default scope audited server-side per open.
 * Directory/Notifications have no cookie endpoint yet, so they do
 * not render as dead controls.
 */
import { useEffect, useMemo, useState } from 'react';
import type {
  ThreadDto, ViewerConversationDto, ViewerMode,
} from '@kanso-relay/shared';
import {
  Avatar, ConversationListItem, EmptyState,
} from '@/components/shared';
import { NavIcon } from '@/components/shared/nav-icons';
import { memberLabelList } from '@/lib/display-name';
import { useHumanAuth } from '@/lib/human-auth';
import { publicIdentityApi, ROLE_LABELS } from '@/lib/identity-api';
import type { Route } from '@/lib/routes';
import { MembersPage } from '../settings/MembersPage';
import { ProfileSecurity } from './ProfileSecurity';
import { HumanConversationPane } from './HumanConversationPane';

type HumanRoute = 'messages' | 'monitor' | 'settings' | 'profile';

export function HumanWorkspace() {
  const { state, api, signOut } = useHumanAuth();
  const routing = state.status === 'active' ? state.routing : null;
  const [routeChoice, setRoute] = useState<HumanRoute | null>(null);
  const route: HumanRoute = routeChoice
    ?? (routing?.landing === 'monitor' ? 'monitor' : 'messages');
  const mode: ViewerMode = route === 'monitor' ? 'monitor' : 'messages';
  const [threads, setThreads] = useState<ThreadDto[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [conversation, setConversation] =
    useState<ViewerConversationDto | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const identityApi = useMemo(() => publicIdentityApi(), []);

  useEffect(() => {
    if (route !== 'messages' && route !== 'monitor') return;
    let live = true;
    setLoaded(false);
    setConversation(null);
    api.listHumanThreads(mode)
      .then((page) => {
        if (!live) return;
        setThreads(page.data);
        setSelected((prev) =>
          prev && page.data.some((t) => t.id === prev)
            ? prev
            : (page.data[0]?.id ?? null));
        setError(null);
      })
      .catch(() => {
        if (live) setError('Không tải được danh sách hội thoại.');
      })
      .finally(() => {
        if (live) setLoaded(true);
      });
    return () => { live = false; };
  }, [api, mode, route]);

  useEffect(() => {
    if (!selected || (route !== 'messages' && route !== 'monitor')) return;
    let live = true;
    api.getHumanConversation(mode, selected)
      .then((result) => { if (live) setConversation(result); })
      .catch(() => {
        if (live) setError('Không mở được hội thoại này.');
      });
    return () => { live = false; };
  }, [api, mode, route, selected]);

  if (!routing) return null;
  const nav: Array<{ route: HumanRoute; label: string }> = [
    ...(routing.canMessages
      ? [{ route: 'messages' as const, label: 'Messages' }] : []),
    ...(routing.canMonitor
      ? [{ route: 'monitor' as const, label: 'Monitor' }] : []),
    ...(routing.role === 'owner' || routing.role === 'admin'
      ? [{ route: 'settings' as const, label: 'Settings' }] : []),
    { route: 'profile', label: 'Profile' },
  ];
  const name = routing.displayName ?? routing.email;

  return (
    <div className="flex h-dvh bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <aside className="hidden w-[var(--sidebar-width)] shrink-0 flex-col items-center border-r border-[var(--border-default)] bg-[var(--bg-surface)] py-4 md:flex">
        <div aria-hidden className="mb-6 grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]">K</div>
        <nav aria-label="Chính" className="flex flex-col gap-1">
          {nav.map((item) => (
            <button
              key={item.route}
              type="button"
              aria-label={item.label}
              aria-current={route === item.route ? 'page' : undefined}
              onClick={() => setRoute(item.route)}
              className={`grid min-h-11 min-w-11 place-items-center rounded-[var(--radius-md)] px-2 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] ${route === item.route ? 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'}`}
            >
              <NavIcon route={item.route as Route} />
              {item.label}
            </button>
          ))}
        </nav>
        <div className="mt-auto flex flex-col items-center gap-2 px-1 text-center">
          <Avatar name={name} size="sm" />
          <span className="max-w-16 truncate text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] text-[var(--text-secondary)]">
            {name}
          </span>
          <button
            type="button"
            onClick={() => void signOut()}
            className="min-h-11 rounded-[var(--radius-md)] px-2 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            Log out
          </button>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <main className="min-h-0 flex-1">
          {route === 'settings' ? (
            <div className="h-full overflow-y-auto p-4 sm:p-6">
              <MembersPage
                api={identityApi}
                currentRole={routing.role ?? undefined}
              />
            </div>
          ) : route === 'profile' ? (
            <div className="h-full overflow-y-auto">
              <section className="mx-auto max-w-xl p-[var(--space-6)]">
                <div className="rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-6)]">
                  <Avatar name={name} size="lg" />
                  <h1 className="mt-[var(--space-4)] text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold">
                    {name}
                  </h1>
                  <p className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
                    {routing.email}
                    {routing.role ? ` · ${ROLE_LABELS[routing.role]}` : ''}
                  </p>
                  <ProfileSecurity />
                </div>
              </section>
            </div>
          ) : (
            <div className="grid h-full min-h-0 grid-cols-1 grid-rows-[minmax(0,1fr)] lg:grid-cols-[var(--conversation-list-width)_minmax(0,1fr)]">
              <section
                aria-label={`${mode} conversations`}
                className={`min-h-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-surface)] ${selected ? 'hidden lg:flex' : 'flex'}`}
              >
                <header className="flex items-center justify-between px-4 pb-2 pt-5">
                  <div>
                    <p className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] tracking-widest text-[var(--text-muted)]">
                      KANSO RELAY
                    </p>
                    <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold">
                      {mode === 'messages' ? 'Messages' : 'Monitor'}
                    </h1>
                  </div>
                  <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-1">
                    {threads.length}
                  </span>
                </header>
                <div className="min-h-0 flex-1 overflow-y-auto" role="list">
                  {!loaded && <p role="status" className="p-4">Đang tải hội thoại…</p>}
                  {error && <p role="alert" className="p-4 text-[var(--status-error)]">{error}</p>}
                  {loaded && threads.length === 0 && (
                    <EmptyState
                      title={mode === 'messages'
                        ? 'Chưa có hội thoại nào bạn tham gia.'
                        : 'Chưa có hội thoại nào được chia sẻ để giám sát.'}
                      hint={mode === 'messages'
                        ? 'Gửi tin trong Messages thuộc lát cắt tiếp theo; hiện tại bạn chỉ xem được hội thoại mình là thành viên.'
                        : 'Quyền Monitor do Owner cấp theo từng hội thoại.'}
                    />
                  )}
                  {threads.map((item) => {
                    const names = memberLabelList(item.members);
                    return (
                      <ConversationListItem
                        key={item.id}
                        title={names.join(', ') || 'Hội thoại'}
                        preview={item.kind === 'dm'
                          ? 'Trực tiếp'
                          : `Nhóm · ${item.members.length} thành viên`}
                        group={item.kind === 'group'}
                        members={names}
                        memberCount={item.members.length}
                        time={new Date(item.updatedAt).toLocaleString()}
                        unread={0}
                        selected={selected === item.id}
                        onSelect={() => setSelected(item.id)}
                      />
                    );
                  })}
                </div>
              </section>
              <HumanConversationPane
                mode={mode}
                selected={selected}
                conversation={conversation}
                error={error}
                api={api}
                onBack={() => setSelected(null)}
              />
            </div>
          )}
        </main>
        <nav
          aria-label="Chính"
          className="flex border-t border-[var(--border-default)] bg-[var(--bg-surface)] md:hidden"
        >
          {nav.map((item) => (
            <button
              key={item.route}
              type="button"
              aria-label={item.label}
              aria-current={route === item.route ? 'page' : undefined}
              onClick={() => setRoute(item.route)}
              className={`flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 px-0.5 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] ${route === item.route ? 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]' : 'text-[var(--text-secondary)]'}`}
            >
              <NavIcon route={item.route as Route} />
              {item.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => void signOut()}
            className="flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 px-0.5 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] text-[var(--text-secondary)]"
          >
            Log out
          </button>
        </nav>
      </div>
    </div>
  );
}
