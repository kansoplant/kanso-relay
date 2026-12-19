import { useEffect, useMemo, useState } from 'react';
import { AuthProvider, useApi, useAuth } from '@/lib/auth';
import type { Route } from '@/lib/routes';
import { AppShell } from '@/components/layout/AppShell';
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
  publicIdentityApi, stripInviteTokenFromHistory,
} from '@/lib/identity-api';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * M8.5 shell: six destinations. Messages and Monitor stay mounted
 * (hidden) so list/filter/selection state survives switching —
 * the slice-2 fix for the list flashing to empty after Monitor.
 */
function Dashboard() {
  const { isAuthenticated, initializing, me, logout } = useAuth();
  const api = useApi();
  // Identity client for the Monitor observer UI (Slice 3): the
  // server capability (canManageViewers) gates the people button /
  // viewers panel, so viewer sessions get the client too. Cookie-only
  // (publicIdentityApi), NOT built from the kv_ token client: a kv_
  // session has no identity cookie, so its viewers call 401/403s —
  // that must not fire the token client's onUnauthorized logout.
  const identityApi = useMemo(() => publicIdentityApi(), []);
  const [route, setRoute] = useState<Route>('messages');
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
      <main className="flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] px-4">
        <LoginForm />
      </main>
    );
  }

  if (me?.scope === 'viewer') {
    return <ViewerWorkspace agentId={me.agentId} handle={me.handle} displayName={me.displayName} onLogout={logout} identityApi={identityApi} />;
  }

  return (
    <AppShell route={route} onNavigate={setRoute} notificationUnread={notificationUnread}>
      <div className={route === 'messages' ? 'h-full' : 'hidden'}>
        <MessagesPage mode="messages" currentHandle={me?.handle} openThreadRequest={threadRequest} />
      </div>
      <div className={route === 'monitor' ? 'h-full' : 'hidden'}>
        <MessagesPage mode="monitor" currentHandle={me?.handle} />
      </div>
      {route === 'directory' && (
        <DirectoryPage onOpenThread={(threadId, mode) => {
          if (mode === 'messages') setThreadRequest({ threadId, nonce: Date.now() });
          setRoute(mode);
        }} />
      )}
      {route === 'notifications' && <NotificationsPage onUnreadChange={setNotificationUnread} onOpen={(n) => setRoute(n.category === 'monitor' ? 'monitor' : 'messages')} />}
      {route === 'settings' && (
        <div className="h-full overflow-y-auto p-4 sm:p-6"><SecurityPage /></div>
      )}
      {route === 'profile' && (
        <div className="h-full overflow-y-auto"><ProfilePage displayName={me?.displayName ?? undefined} handle={me?.handle} role={me?.scope === 'admin' ? 'Admin' : 'Agent'} /></div>
      )}
    </AppShell>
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
  return (
    <AuthProvider>
      <Dashboard />
    </AuthProvider>
  );
}
