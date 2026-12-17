import { useState } from 'react';
import { AuthProvider, useAuth } from '@/lib/auth';
import type { Route } from '@/lib/routes';
import { AppShell } from '@/components/layout/AppShell';
import { LoginForm } from '@/components/LoginForm';
import { MessagesPage } from '@/pages/MessagesPage';
import { ConnectionsPage } from '@/pages/ConnectionsPage';
import { SecurityPage } from '@/pages/security/SecurityPage';
import { EmptyState } from '@/components/shared';
import { ViewerWorkspace } from '@/pages/ViewerWorkspace';
import { Skeleton } from '@/components/ui/skeleton';

/**
 * M8.5 shell: six destinations. Messages and Monitor stay mounted
 * (hidden) so list/filter/selection state survives switching —
 * the slice-2 fix for the list flashing to empty after Monitor.
 */
function Dashboard() {
  const { isAuthenticated, initializing, me, logout } = useAuth();
  const [route, setRoute] = useState<Route>('messages');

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
    <AppShell route={route} onNavigate={setRoute}>
      <div className={route === 'messages' ? 'h-full' : 'hidden'}>
        <MessagesPage mode="messages" currentHandle={me?.handle} />
      </div>
      <div className={route === 'monitor' ? 'h-full' : 'hidden'}>
        <MessagesPage mode="monitor" currentHandle={me?.handle} />
      </div>
      {route === 'directory' && (
        <div className="h-full overflow-y-auto p-4 sm:p-6"><ConnectionsPage /></div>
      )}
      {route === 'notifications' && (
        <EmptyState title="Chưa có thông báo" hint="Thông báo sự kiện Relay thuộc lát Notifications; chưa hiện dữ liệu giả." />
      )}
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
