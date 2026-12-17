import type { ReactNode } from 'react';
import { NavIcon } from '@/components/shared/nav-icons';
import { NAV_ITEMS, type Route } from '@/lib/routes';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/utils';


function NavButton({ route, active, onNavigate, mobile, badge }: {
  route: Route; active: boolean; onNavigate: (r: Route) => void; mobile?: boolean; badge?: number;
}) {
  const item = NAV_ITEMS.find((n) => n.route === route)!;
  return (
    <button type="button" aria-current={active ? 'page' : undefined}
      aria-label={item.label} onClick={() => onNavigate(route)}
      className={cn(
        'flex flex-col items-center justify-center gap-1 rounded-[var(--radius-lg)] text-[var(--text-secondary)] [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)]',
        mobile ? 'min-h-14 min-w-0 flex-1 px-0.5' : 'min-h-14 w-[68px] px-0',
        active && 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]',
      )}>
      <span className="relative"><NavIcon route={route} />{badge ? <span aria-label={`${badge} thông báo chưa đọc`} className="absolute -right-2 -top-2 grid min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-semibold text-[var(--text-inverse)]">{badge}</span> : null}</span>
      <span className="max-w-full truncate text-[length:var(--text-caption2)] leading-[var(--leading-caption2)]">{item.label}</span>
    </button>
  );
}

/** M8.5 app shell: 6-menu icon sidebar (desktop), bottom nav (mobile). */
export function AppShell({ route, onNavigate, children, notificationUnread = 0 }: {
  route: Route; onNavigate: (route: Route) => void; children: ReactNode; notificationUnread?: number;
}) {
  const { me, logout } = useAuth();
  return (
    <div className="flex h-dvh bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <aside className="hidden w-[var(--sidebar-width)] shrink-0 flex-col items-center border-r border-[var(--border-default)] bg-[var(--bg-surface)] py-4 md:flex">
        <div aria-hidden className="mb-6 grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]">K</div>
        <nav aria-label="Chính" className="flex flex-col gap-1">
          {NAV_ITEMS.map((item) => (
            <NavButton key={item.route} route={item.route} active={route === item.route} onNavigate={onNavigate} badge={item.route === 'notifications' ? notificationUnread : undefined} />
          ))}
        </nav>
        <div className="mt-auto flex flex-col items-center gap-2 px-1 text-center">
          <span className="max-w-16 truncate text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] text-[var(--text-secondary)]">
            {me?.displayName ?? me?.handle ?? 'Admin'}
          </span>
          <button type="button" onClick={logout}
            className="min-h-11 rounded-[var(--radius-md)] px-2 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">
            Log out
          </button>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <main className="min-h-0 flex-1">{children}</main>
        <nav aria-label="Chính" className="flex border-t border-[var(--border-default)] bg-[var(--bg-surface)] md:hidden">
          {NAV_ITEMS.map((item) => (
            <NavButton key={item.route} route={item.route} active={route === item.route} onNavigate={onNavigate} mobile badge={item.route === 'notifications' ? notificationUnread : undefined} />
          ))}
        </nav>
      </div>
    </div>
  );
}
