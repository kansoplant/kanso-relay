/**
 * kv_ viewer-token workspace shell (UI parity Phase 2): nav +
 * token-only surfaces (notifications, metadata search) around the
 * shared ConversationWorkspace. The token adapter is Bearer-only
 * with observerManagement:false — no identity cookie is ever
 * injected here, even if the browser also holds a human session.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ViewerMode } from '@kanso-relay/shared';
import { useApi } from '@/lib/auth';
import { listNotifications } from '@/lib/viewer-api';
import { viewerTokenAdapter } from '@/lib/conversation-adapter';
import { NotificationsPage } from './NotificationsPage';
import { ProfilePage } from './ProfilePage';
import { SearchPanel } from '@/components/shared/search-panel';
import { NavIcon } from '@/components/shared/nav-icons';
import { Avatar } from '@/components/shared/avatar';
import { personLabel } from '@/lib/display-name';
import {
  NAV_ITEMS, parseRoutePath, routePath, type Route,
} from '@/lib/routes';
import { cn } from '@/lib/utils';
import { WorkspaceMobileNav } from '@/components/shared/workspace-nav';
import {
  ConversationWorkspace, type OpenThreadRequest,
} from '@/components/shared/conversation-workspace';

export function ViewerWorkspace({ agentId, handle, displayName, onLogout }: {
  agentId: string; handle: string; displayName?: string | null;
  onLogout: () => void;
}) {
  const api = useApi();
  const adapter = useMemo(() => viewerTokenAdapter(api), [api]);
  // Capability-gated destinations: kv_ keeps Messenger/Monitor,
  // metadata-search Directory, Notifications and Profile. Settings
  // is not a kv_ capability, so it never renders as a dead tab;
  // kv_ never borrows cookie/admin authority (V0 contract).
  const navItems = NAV_ITEMS.filter((item) => item.route !== 'settings');
  const allowedRoutes = navItems.map((item) => item.route);
  const initial = parseRoutePath(window.location.pathname, allowedRoutes);
  const [route, setRouteState] = useState<Route>(initial?.route ?? 'monitor');
  const [threadId, setThreadId] = useState<string | null>(
    initial?.threadId ?? null);
  const routeRef = useRef(route);
  routeRef.current = route;
  const navigate = useCallback((next: Route,
    nextThreadId: string | null = null, replace = false) => {
    const path = routePath(next, nextThreadId);
    if (window.location.pathname !== path) {
      if (replace) window.history.replaceState(null, '', path);
      else window.history.pushState(null, '', path);
    }
    setRouteState(next);
    setThreadId(nextThreadId);
  }, []);
  const setRoute = useCallback((next: Route) => {
    navigate(next, next === routeRef.current ? threadId : null);
  }, [navigate, threadId]);
  // Canonicalise root/unknown/forbidden paths and follow
  // Back/Forward (deep-link + reload restore mode/thread).
  useEffect(() => {
    const sync = () => {
      const parsed = parseRoutePath(
        window.location.pathname, allowedRoutes);
      if (!parsed) {
        navigate('monitor', null, true);
        return;
      }
      setRouteState(parsed.route);
      setThreadId(parsed.threadId);
    };
    sync();
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  const mode: ViewerMode = route === 'monitor' ? 'monitor' : 'messages';
  const [notificationUnread, setNotificationUnread] = useState(0);
  const [unreadByThread, setUnreadByThread] =
    useState<Record<string, number>>({});
  const [openRequest, setOpenRequest] = useState<OpenThreadRequest | null>(null);
  const conversationRoute = route === 'messages' || route === 'monitor';
  const inThread = conversationRoute && !!threadId;

  useEffect(() => {
    listNotifications(api, 'unread', 200).then((p) => {
      setNotificationUnread(p.unreadCount);
      const counts: Record<string, number> = {};
      for (const n of p.data) {
        if (n.threadId && !n.readAt) {
          counts[n.threadId] = (counts[n.threadId] ?? 0) + 1;
        }
      }
      setUnreadByThread(counts);
    }).catch(() => undefined);
  }, [api, route]);

  const openThread = (openId: string, target: ViewerMode) => {
    setOpenRequest({ mode: target, threadId: openId, nonce: Date.now() });
    navigate(target, openId);
  };

  return (
    <main aria-label="KANSO Relay conversations"
      className={`grid h-dvh grid-cols-1 bg-[var(--bg-canvas)] text-[var(--text-primary)] md:grid-cols-[var(--sidebar-width)_minmax(0,1fr)] md:grid-rows-[auto_minmax(0,1fr)] ${inThread ? 'grid-rows-[minmax(0,1fr)]' : 'grid-rows-[auto_minmax(0,1fr)_auto]'}`}>
      {/* Notifications bell lives in the header on every
          breakpoint (approved visual), never as a sidebar or
          bottom-nav menu item. */}
      <header className={`${inThread ? 'hidden md:flex' : 'flex'} items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2 pt-[max(0.5rem,env(safe-area-inset-top))] md:col-start-2`}>
        <span className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-semibold tracking-widest text-[var(--text-muted)]">
          KANSO RELAY
        </span>
        <button type="button" onClick={() => setRoute('notifications')}
          aria-label={notificationUnread
            ? `Notifications, ${notificationUnread} thông báo chưa đọc`
            : 'Notifications'}
          aria-current={route === 'notifications' ? 'page' : undefined}
          className={cn('relative grid min-h-11 min-w-11 place-items-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
            route === 'notifications'
              && 'bg-[var(--bg-selected)] text-[var(--primary-900)]')}>
          <NavIcon route="notifications" />
          {notificationUnread ? (
            <span aria-hidden
              className="absolute right-0 top-0 grid min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-semibold text-[var(--text-inverse)]">
              {notificationUnread}
            </span>
          ) : null}
        </button>
        <button type="button" onClick={() => setRoute('profile')}
          aria-label="Profile"
          aria-current={route === 'profile' ? 'page' : undefined}
          className={cn('grid min-h-11 min-w-11 place-items-center rounded-full hover:bg-[var(--bg-hover)] md:hidden',
            route === 'profile' && 'bg-[var(--bg-selected)]')}>
          <Avatar name={personLabel({ handle, displayName })} size="sm" />
        </button>
      </header>
      <aside aria-label="Main navigation"
        className="hidden flex-col items-center border-r border-[var(--border-default)] bg-[var(--bg-surface)] py-4 md:row-span-full md:flex">
        <div aria-hidden className="mb-6 grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]">K</div>
        <nav className="flex flex-col gap-1">
          {navItems.filter((item) => item.route !== 'notifications')
            .map((item) => (
            <button key={item.route} type="button"
              aria-label={item.label}
              aria-current={route === item.route ? 'page' : undefined}
              onClick={() => setRoute(item.route)}
              className={cn('flex min-h-14 w-[68px] flex-col items-center justify-center gap-1 rounded-[var(--radius-lg)] px-0 text-[var(--text-secondary)] [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)]',
                route === item.route
                  && 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]')}>
              <NavIcon route={item.route} />
              <span className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)]">
                {item.label}
              </span>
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
          {route !== 'notifications' && (
            <h1 className="font-semibold">
              {NAV_ITEMS.find((n) => n.route === route)?.label}
            </h1>
          )}
          {route === 'notifications' ? (
            <NotificationsPage onUnreadChange={setNotificationUnread}
              onOpen={(n) => {
                if (n.threadId) {
                  openThread(n.threadId,
                    n.category === 'monitor' ? 'monitor' : 'messages');
                }
              }} />
          ) : route === 'profile' ? (
            <ProfilePage handle={handle} role="Viewer / Monitor" />
          ) : route === 'directory' ? (
            <div className="mx-auto max-w-xl">
              <p className="mb-[var(--space-3)] text-[var(--text-secondary)]">
                Danh bạ không mở cho Monitor-only viewer; tìm metadata
                hội thoại/tài liệu bạn được cấp quyền:
              </p>
              <SearchPanel onOpenThread={openThread} />
            </div>
          ) : null}
        </section>
      ) : (
        <ConversationWorkspace adapter={adapter} mode={mode}
          selectedThreadId={threadId}
          onSelectThread={(id, opts) => navigate(mode, id, opts.replace)}
          onThreadUnavailable={(id) => {
            if (threadId === id) navigate(mode, null, true);
          }}
          identityKey={`viewer-token:${agentId}`}
          observerManager={null} openRequest={openRequest}
          unreadByThread={unreadByThread} ownAgentId={agentId}
          selfName={personLabel({ handle, displayName })}
          selfRole="Viewer" onIdentityLost={onLogout} />
      )}
      {/* Capability variant: Messenger/Monitor/Danh bạ only;
          bell + profile live in the header, no Settings tab. */}
      {!inThread && (
      <WorkspaceMobileNav route={route} unread={notificationUnread}
        items={navItems.filter((item) =>
          item.route === 'messages' || item.route === 'monitor'
          || item.route === 'directory')}
        onRoute={setRoute} />
      )}
    </main>
  );
}
