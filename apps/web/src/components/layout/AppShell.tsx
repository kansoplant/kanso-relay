import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { NAV_ITEMS, type Route } from '@/lib/routes';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/utils';

/**
 * App shell: sidebar + topbar, responsive.
 *
 * - Desktop (≥1024px): fixed sidebar on the left.
 * - Mobile/tablet: topbar with a menu button; the sidebar becomes an
 *   overlay drawer that closes on navigation.
 * - The operator identity (`GET /me`) and a logout button live in the
 *   sidebar footer / topbar.
 */
export function AppShell({
  route,
  onNavigate,
  children,
}: {
  route: Route;
  onNavigate: (route: Route) => void;
  children: ReactNode;
}) {
  const { me, logout } = useAuth();
  const [drawerOpen, setDrawerOpen] = useState(false);

  const navigate = (next: Route) => {
    onNavigate(next);
    setDrawerOpen(false);
  };

  const nav = (
    <nav aria-label="Dashboard" className="flex flex-col gap-0.5 px-3 py-3">
      {NAV_ITEMS.map((item) => {
        const active = item.route === route;
        return (
          <button
            key={item.route}
            type="button"
            aria-current={active ? 'page' : undefined}
            onClick={() => navigate(item.route)}
            className={cn(
              'rounded-md px-3 py-2 text-left text-sm font-medium transition-colors',
              active
                ? 'bg-muted text-foreground'
                : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
            )}
          >
            {item.label}
          </button>
        );
      })}
    </nav>
  );

  const identity = (
    <div className="border-t border-border px-4 py-3">
      <p className="truncate text-sm font-medium">{me?.displayName ?? me?.handle ?? 'Admin'}</p>
      <p className="truncate text-xs text-muted-foreground">
        {me?.handle} · admin
      </p>
      <Button variant="ghost" size="sm" className="mt-2 h-7 px-2 text-xs" onClick={logout}>
        Log out
      </Button>
    </div>
  );

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      {/* Desktop sidebar */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-border lg:flex">
        <div className="border-b border-border px-4 py-4">
          <p className="text-base font-semibold tracking-tight">KANSO Relay</p>
          <p className="text-xs text-muted-foreground">Management dashboard</p>
        </div>
        <div className="flex-1">{nav}</div>
        {identity}
      </aside>

      {/* Mobile drawer */}
      {drawerOpen && (
        <div className="fixed inset-0 z-40 lg:hidden" role="dialog" aria-label="Navigation menu">
          <button
            aria-label="Close navigation menu"
            className="absolute inset-0 bg-black/40"
            onClick={() => setDrawerOpen(false)}
          />
          <aside className="absolute inset-y-0 left-0 flex w-64 flex-col bg-card shadow-lg">
            <div className="flex items-center justify-between border-b border-border px-4 py-4">
              <p className="text-base font-semibold tracking-tight">KANSO Relay</p>
              <Button variant="ghost" size="sm" onClick={() => setDrawerOpen(false)}>
                Close
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto">{nav}</div>
            {identity}
          </aside>
        </div>
      )}

      {/* Main column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-10 flex h-14 items-center gap-3 border-b border-border bg-background/95 px-4 backdrop-blur sm:px-6">
          <Button
            variant="ghost"
            size="sm"
            className="lg:hidden"
            aria-label="Open navigation menu"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen(true)}
          >
            Menu
          </Button>
          <p className="truncate text-sm font-semibold">
            {NAV_ITEMS.find((item) => item.route === route)?.label}
          </p>
          <span className="ml-auto hidden text-xs text-muted-foreground sm:block">
            {me?.handle}
          </span>
        </header>
        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6">{children}</main>
        <footer className="border-t border-border px-4 py-3 text-center text-xs text-muted-foreground sm:px-6">
          KANSO Relay — communication infrastructure. Dashboard shows metadata only;
          message content is never displayed here.
        </footer>
      </div>
    </div>
  );
}
