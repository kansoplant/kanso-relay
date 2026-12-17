import { useEffect, useState } from 'react';
import { AuthProvider, useApi, useAuth } from '@/lib/auth';
import type { Route } from '@/lib/routes';
import { AppShell } from '@/components/layout/AppShell';
import { LoginForm } from '@/components/LoginForm';
import { MessagesPage } from '@/pages/MessagesPage';
import { DirectoryPage } from '@/pages/DirectoryPage';
import { NotificationsPage } from '@/pages/NotificationsPage';
import { listNotifications } from '@/lib/viewer-api';
import { SecurityPage } from '@/pages/security/SecurityPage';
import { ViewerWorkspace } from '@/pages/ViewerWorkspace';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * M8.5 shell: six destinations. Messages and Monitor stay mounted
 * (hidden) so list/filter/selection state survives switching —
 * the slice-2 fix for the list flashing to empty after Monitor.
 */
function Dashboard() {
  const { isAuthenticated, initializing, me, logout } = useAuth();
  const api = useApi();
  const [route, setRoute] = useState<Route>('messages');
  const [notificationUnread, setNotificationUnread] = useState(0);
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
    return <ViewerWorkspace agentId={me.agentId} handle={me.handle} onLogout={logout} />;
  }

  return (
    <AppShell route={route} onNavigate={setRoute} notificationUnread={notificationUnread}>
      <div className={route === 'messages' ? 'h-full' : 'hidden'}>
        <MessagesPage mode="messages" currentHandle={me?.handle} />
      </div>
      <div className={route === 'monitor' ? 'h-full' : 'hidden'}>
        <MessagesPage mode="monitor" currentHandle={me?.handle} />
      </div>
      {route === 'directory' && (
        <DirectoryPage />
      )}
      {route === 'notifications' && <NotificationsPage onUnreadChange={setNotificationUnread} onOpen={(n) => setRoute(n.category === 'monitor' ? 'monitor' : 'messages')} />}
      {route === 'settings' && (
        <div className="h-full overflow-y-auto p-4 sm:p-6"><SecurityPage /></div>
      )}
      {route === 'profile' && (
        <div className="p-6">
          <h1 className="font-semibold">Profile</h1>
          <p>{me?.displayName ?? me?.handle}</p>
          <p className="text-[var(--text-secondary)]">{me?.handle} · Bảo mật đăng nhập thuộc M9.</p>
        </div>
      )}
    </AppShell>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <Dashboard />
    </AuthProvider>
  );
}
