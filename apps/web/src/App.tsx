import { useCallback, useEffect, useRef, useState } from 'react';
import { AuthProvider, useApi, useAuth } from '@/lib/auth';
import {
  NAV_ITEMS, parseRoutePath, routePath, type Route,
} from '@/lib/routes';
import { AppShell } from '@/components/layout/AppShell';
import { CHAT_THREAD_OUTLET_CLASS } from '@/components/layout/app-shell-frame';
import { LoginForm } from '@/components/LoginForm';
import { MessagesPage } from '@/pages/MessagesPage';
import { DirectoryPage } from '@/pages/DirectoryPage';
import { NotificationsPage } from '@/pages/NotificationsPage';
import { ProfilePage } from '@/pages/ProfilePage';
import { listNotifications } from '@/lib/viewer-api';
import { SecurityPage } from '@/pages/security/SecurityPage';
import { ViewerWorkspace } from '@/pages/ViewerWorkspace';
import { AcceptInvitePage } from '@/pages/AcceptInvitePage';
import { GoogleCompletePage } from '@/pages/GoogleCompletePage';
import {
  inviteTokenFromLocation, isGoogleCompletePath, isInvitePath,
  stripInviteTokenFromHistory,
} from '@/lib/identity-api';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import { HumanAuthProvider, useHumanAuth } from '@/lib/human-auth';
import {
  isForgotPasswordPath, isResetPasswordPath,
} from '@/lib/human-session-api';
import { HumanLoginPage } from '@/pages/human/HumanLoginPage';
import { HumanWorkspace } from '@/pages/human/HumanWorkspace';
import {
  ForgotPasswordPage, ResetPasswordPage,
} from '@/pages/human/PasswordRecoveryPages';
import { TotpEnrollPage } from '@/pages/human/TotpEnrollPage';
import {
  BlockedAccountPage, StepUpGatePage,
} from '@/pages/human/StepUpGatePage';

/**
 * M8.5 shell: six destinations. Messages and Monitor stay mounted
 * (hidden) so list/filter/selection state survives switching —
 * the slice-2 fix for the list flashing to empty after Monitor.
 */
function Dashboard({ capabilities }: { capabilities: import('@/lib/human-session-api').IdentityCapabilitiesDto }) {
  const { isAuthenticated, initializing, me, logout } = useAuth();
  const api = useApi();
  // UI parity: the kv_ workspace gets no identity client at all;
  // observer management is cookie Owner UI only (human workspace).
  // Canonical URLs (V0): /messenger[/<id>], /monitor[/<id>],
  // /directory, /notifications, /settings, /profile. Reload,
  // deep-link and Back/Forward restore route + thread.
  const allowedRoutes = NAV_ITEMS.map((item) => item.route);
  const initial = parseRoutePath(window.location.pathname, allowedRoutes);
  const [route, setRouteState] = useState<Route>(initial?.route ?? 'messages');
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
  // URL ownership: the admin/agent dashboard syncs here; a kv_
  // viewer session's ViewerWorkspace owns the URL instead (its
  // landing is Monitor), so never canonicalise on its behalf.
  const ownsUrl = isAuthenticated && me?.scope !== 'viewer';
  useEffect(() => {
    if (!ownsUrl) return;
    const sync = () => {
      const parsed = parseRoutePath(
        window.location.pathname, allowedRoutes);
      if (!parsed) {
        navigate('messages', null, true);
        return;
      }
      setRouteState(parsed.route);
      setThreadId(parsed.threadId);
    };
    sync();
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, [ownsUrl]);
  const [notificationUnread, setNotificationUnread] = useState(0);
  const [threadRequest, setThreadRequest] = useState<{ threadId: string; nonce: number } | null>(null);
  useEffect(() => { if (isAuthenticated && me?.scope !== 'viewer') listNotifications(api, 'unread', 1).then((p) => setNotificationUnread(p.unreadCount)).catch(() => undefined); }, [api, isAuthenticated, me?.scope, route]);

  if (initializing) {
    return (
      <main className="flex min-h-screen items-center justify-center px-4" role="status" aria-label="Checking saved session">
        <Skeleton className="h-64 w-full max-w-sm" />
      </main>
    );
  }
  if (!isAuthenticated) {
    return (
      <HumanLoginPage
        capabilities={capabilities}
        tokenFallback={<LoginForm embedded />}
      />
    );
  }

  if (me?.scope === 'viewer') {
    return <ViewerWorkspace agentId={me.agentId} handle={me.handle} displayName={me.displayName} onLogout={logout} />;
  }

  return (
    <AppShell route={route} onNavigate={setRoute} notificationUnread={notificationUnread}
      outletClassName={route === 'messages' && threadId
        ? CHAT_THREAD_OUTLET_CLASS : undefined}>
      <div className={route === 'messages' ? 'h-full' : 'hidden'}>
        <MessagesPage mode="messages" currentHandle={me?.handle}
          openThreadRequest={threadRequest}
          selectedThreadId={route === 'messages' ? threadId : null}
          onSelectThread={(id, opts) => {
            if (routeRef.current === 'messages') {
              navigate('messages', id, opts.replace);
            }
          }} />
      </div>
      <div className={route === 'monitor' ? 'h-full' : 'hidden'}>
        <MessagesPage mode="monitor" currentHandle={me?.handle} />
      </div>
      {route === 'directory' && (
        <DirectoryPage onOpenThread={(openId, mode) => {
          if (mode === 'messages') {
            setThreadRequest({ threadId: openId, nonce: Date.now() });
          }
          navigate(mode, openId);
        }} />
      )}
      {route === 'notifications' && <NotificationsPage onUnreadChange={setNotificationUnread} onOpen={(n) => navigate(n.category === 'monitor' ? 'monitor' : 'messages', n.threadId ?? null)} />}
      {route === 'settings' && (
        <div className="h-full overflow-y-auto p-4 sm:p-6"><SecurityPage /></div>
      )}
      {route === 'profile' && (
        <div className="h-full overflow-y-auto"><ProfilePage displayName={me?.displayName ?? undefined} handle={me?.handle} role={me?.scope === 'admin' ? 'Quản trị' : 'Agent'} /></div>
      )}
    </AppShell>
  );
}

/**
 * Human session first (Slice 4): an active cookie session lands by
 * server routing/gate and clears any stored token; anonymous falls
 * through to the token dashboard (transition fallback) whose login
 * page is the human sign-in card.
 */
function Root() {
  const { state, refresh } = useHumanAuth();
  if (state.status === 'checking') {
    return (
      <main className="flex min-h-screen items-center justify-center px-4" role="status" aria-label="Checking saved session">
        <Skeleton className="h-64 w-full max-w-sm" />
      </main>
    );
  }
  if (state.status === 'error') {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[var(--bg-canvas)] px-4">
        <p role="alert" className="text-[var(--status-error)]">
          Không kiểm tra được phiên đăng nhập: {state.message}
        </p>
        <Button type="button" onClick={() => void refresh()}>Thử lại</Button>
      </main>
    );
  }
  if (state.status === 'active') {
    const { gate } = state.routing;
    if (gate === 'totp_enrollment_required') return <TotpEnrollPage />;
    if (gate === 'step_up_required') return <StepUpGatePage />;
    // Soft lock keeps the workspace mounted under the overlay so
    // screen/thread/form context survives the unlock (ADR-0028).
    if (gate !== 'ok' && gate !== 'session_locked_inactivity') {
      return <BlockedAccountPage gate={gate} />;
    }
    return <HumanWorkspace />;
  }
  return (
    <AuthProvider>
      <Dashboard capabilities={state.capabilities} />
    </AuthProvider>
  );
}

export default function App() {
  // Public invite acceptance (M9 Slice 2): render before (and
  // outside) the token-login dashboard. The route/token are captured
  // once — the token (mail link: /invite#token=...) is then stripped
  // from history, so re-reading the URL would lose the page.
  const [invite] = useState(() => ({
    googleComplete: isGoogleCompletePath(window.location.pathname),
    onInvitePath: isInvitePath(window.location.pathname),
    token: inviteTokenFromLocation(),
  }));
  useEffect(() => {
    if (invite.token) stripInviteTokenFromHistory();
  }, [invite.token]);
  if (invite.googleComplete) return <GoogleCompletePage />;
  if (invite.onInvitePath) return <AcceptInvitePage token={invite.token} />;
  if (isForgotPasswordPath(window.location.pathname)) {
    return <ForgotPasswordPage />;
  }
  if (isResetPasswordPath(window.location.pathname)) {
    return <ResetPasswordPage />;
  }
  return (
    <HumanAuthProvider>
      <Root />
    </HumanAuthProvider>
  );
}
