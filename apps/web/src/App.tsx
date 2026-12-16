import { useState } from 'react';
import { AuthProvider, useAuth } from '@/lib/auth';
import { NAV_ITEMS, type Route } from '@/lib/routes';
import { AppShell } from '@/components/layout/AppShell';
import { LoginForm } from '@/components/LoginForm';
import { OverviewPage } from '@/pages/OverviewPage';
import { MessagesPage } from '@/pages/MessagesPage';
import { QueuesPage } from '@/pages/QueuesPage';
import { ConnectionsPage } from '@/pages/ConnectionsPage';
import { SecurityPage } from '@/pages/security/SecurityPage';
import { PlaceholderPage } from '@/pages/PlaceholderPage';
import { Skeleton } from '@/components/ui/skeleton';
import { ViewerWorkspace } from '@/pages/ViewerWorkspace';

/**
 * M4 dashboard entry point (Worker A shell + Worker B client/pages).
 * Routing is plain state — no router dependency; the shell owns the nav
 * and each page owns its data fetching (polling, no WebSocket).
 * Messages is member-scoped: the admin only sees threads they belong
 * to (rest.md §5.5) — the shell does not assume admin sees everything.
 */
function Dashboard() {
  const { isAuthenticated, initializing, me, logout } = useAuth();
  const [route, setRoute] = useState<Route>('overview');

  if (initializing) {
    return (
      <main className="flex min-h-screen items-center justify-center px-4" role="status" aria-label="Checking saved session">
        <Skeleton className="h-64 w-full max-w-sm" />
      </main>
    );
  }

  if (!isAuthenticated) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-white px-4">
        <LoginForm />
      </main>
    );
  }

  if (me?.scope === 'viewer') {
    return <ViewerWorkspace agentId={me.agentId} handle={me.handle} onLogout={logout} />;
  }

  return (
    <AppShell route={route} onNavigate={setRoute}>
      {route === 'overview' && <OverviewPage />}
      {route === 'messages' && <MessagesPage />}
      {route === 'queues' && <QueuesPage />}
      {route === 'connections' && <ConnectionsPage />}
      {route === 'security' && <SecurityPage />}
      {route !== 'overview' &&
        route !== 'messages' &&
        route !== 'queues' &&
        route !== 'connections' &&
        route !== 'security' && (
          <PlaceholderPage item={NAV_ITEMS.find((item) => item.route === route) ?? NAV_ITEMS[0]} />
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
