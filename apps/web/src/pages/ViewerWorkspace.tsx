/**
 * kv_ viewer-token workspace shell on the shared S1 app frame:
 * desktop sidebar + bell bar, mobile floating header + floating
 * bottom menu (Dashboard is the "Sắp có" placeholder here;
 * Messenger/Monitor/Danh bạ are real, Settings never renders).
 * Token-only surfaces (notifications, metadata search) around the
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
import { DesktopSidebar } from '@/components/shared/workspace-nav';
import {
  AppShellFrame, CHAT_THREAD_OUTLET_CLASS, MOBILE_HEADER_BUTTON_CLASS,
} from '@/components/layout/app-shell-frame';
import { bottomNavDestinations } from '@/components/layout/mobile-bottom-nav';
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
    <AppShellFrame
      sidebar={(
        <DesktopSidebar route={route} onRoute={setRoute}
          items={navItems.filter((item) => item.route !== 'notifications' && item.route !== 'profile')
            .map((item) => ({ route: item.route, label: item.label }))}
          profileName={personLabel({ handle, displayName })}
          onProfile={() => setRoute('profile')}
          onLogout={onLogout} logoutLabel="Đăng xuất" />
      )}
      headerTitle={NAV_ITEMS.find((n) => n.route === route)?.label ?? 'KANSO Relay'}
      headerActions={(
        <>
          <button type="button" onClick={() => setRoute('notifications')}
            aria-label={notificationUnread
              ? `Thông báo, ${notificationUnread} thông báo chưa đọc`
              : 'Thông báo'}
            aria-current={route === 'notifications' ? 'page' : undefined}
            className={cn(MOBILE_HEADER_BUTTON_CLASS,
              route === 'notifications'
                && 'bg-[var(--bg-selected)] text-[var(--primary-900)]')}>
            <NavIcon route="notifications" />
            {notificationUnread ? (
              <span aria-hidden className="absolute right-0 top-0 grid min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[12px] leading-[14px] font-semibold text-[var(--text-inverse)]">
                {notificationUnread}
              </span>
            ) : null}
          </button>
          <button type="button" onClick={() => setRoute('profile')}
            aria-label="Hồ sơ cá nhân"
            aria-current={route === 'profile' ? 'page' : undefined}
            className={MOBILE_HEADER_BUTTON_CLASS}>
            <Avatar name={personLabel({ handle, displayName })} size="sm" />
          </button>
        </>
      )}
      destinations={bottomNavDestinations({
        messages: 'messages', monitor: 'monitor', directory: 'directory',
      })}
      activeRoute={route}
      outletClassName={conversationRoute && threadId
        ? CHAT_THREAD_OUTLET_CLASS : undefined}
      onNavigate={setRoute}
    >
      <div className="flex h-full min-h-0 flex-col">
        {/* Desktop bell bar: the bell lives in a header on every
            breakpoint, never as a sidebar/bottom-menu item. */}
        <header className="hidden items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2 md:flex">
          <span className="text-[12px] leading-[14px] font-semibold tracking-widest text-[var(--text-muted)]">
            KANSO RELAY
          </span>
          <button type="button" onClick={() => setRoute('notifications')}
            aria-label={notificationUnread
              ? `Thông báo, ${notificationUnread} thông báo chưa đọc`
              : 'Thông báo'}
            aria-current={route === 'notifications' ? 'page' : undefined}
            className={cn(MOBILE_HEADER_BUTTON_CLASS,
              route === 'notifications'
                && 'bg-[var(--bg-selected)] text-[var(--primary-900)]')}>
            <NavIcon route="notifications" />
            {notificationUnread ? (
              <span aria-hidden className="absolute right-0 top-0 grid min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[12px] leading-[14px] font-semibold text-[var(--text-inverse)]">
                {notificationUnread}
              </span>
            ) : null}
          </button>
        </header>
        <div className="min-h-0 flex-1">
      {!conversationRoute ? (
        <section className="h-full min-h-0 overflow-y-auto p-6">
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
            <ProfilePage handle={handle} role="Chỉ xem" />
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
          accessKey="viewer-token"
          observerManager={null} openRequest={openRequest}
          unreadByThread={unreadByThread} ownAgentId={agentId}
          selfName={personLabel({ handle, displayName })}
          selfRole="Viewer" onIdentityLost={onLogout} />
      )}
        </div>
      </div>
    </AppShellFrame>
  );
}
