import { cn } from '@/lib/utils';
import { NavIcon } from '@/components/shared/nav-icons';
import { NAV_ITEMS, type NavItem, type Route } from '@/lib/routes';

/** Bottom-nav label per chốt 2026-12-21 (Danh bạ, not Directory). */
export function bottomNavLabel(item: NavItem): string {
  return item.route === 'directory' ? 'Danh bạ' : item.label;
}

/**
 * Mobile bottom navigation, capability variant (plan M1, chốt
 * 2026-12-21): the chốt destinations are Dashboard / Messenger /
 * Monitor / Danh bạ, but only destinations with a real capability
 * for this entry render — no empty Dashboard tab, no dead button,
 * Settings stays the header gear and Notifications the header
 * bell. Form follows the mobile export: icon + label, clear
 * selected pill, badge only from a real unread source, touch
 * target ≥44px, safe-area inset at the bottom. The nav sits in
 * the shell layout flow (not fixed over content), so it can never
 * cover the last list row.
 */
export function WorkspaceMobileNav({ route, unread, onRoute, items = NAV_ITEMS }: {
  route: Route;
  unread: number;
  onRoute: (route: Route) => void;
  /** Capability-gated destinations; no empty/dead tabs. */
  items?: NavItem[];
}) {
  if (items.length === 0) return null;
  return (
    <nav aria-label="Chính"
      className="flex shrink-0 border-t border-[var(--border-default)] bg-[var(--bg-sidebar)] px-1 pb-[env(safe-area-inset-bottom)] md:hidden">
      {items.map((item) => {
        const label = bottomNavLabel(item);
        const active = route === item.route;
        return (
          <button key={item.route} type="button"
            aria-label={item.route === 'notifications' && unread
              ? `Notifications, ${unread} thông báo chưa đọc`
              : label}
            aria-current={active ? 'page' : undefined}
            onClick={() => onRoute(item.route)}
            className={cn(
              'my-1 flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-[var(--radius-md)] px-0.5 text-[var(--text-secondary)] [transition:var(--transition-interactive)]',
              active
                && 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]')}>
            <span className="relative">
              <NavIcon route={item.route} />
              {item.route === 'notifications' && unread ? (
                <span aria-hidden
                  className="absolute -right-2 -top-2 grid min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-semibold text-[var(--text-inverse)]">
                  {unread}
                </span>
              ) : null}
            </span>
            <span className="max-w-full truncate text-[length:var(--text-caption2)] leading-[var(--leading-caption2)]">
              {label}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

/**
 * Desktop sidebar (export): 76px, sidebar background, brand 40
 * radius 16, nav items 68x56 radius 16 with icon 20 / label 12-14
 * and gap 8, bottom identity block (avatar 36 + "Hồ sơ") above a
 * border-top. Only capability destinations render; the logout
 * control stays as a small labelled button under the identity so
 * no capability is lost to the visual form.
 */
export function DesktopSidebar({ items, route, onRoute, profileName, onProfile, onLogout, logoutLabel = 'Log out', className }: {
  items: { route: Route; label: string; badge?: number }[];
  route: Route;
  onRoute: (route: Route) => void;
  profileName: string;
  onProfile?: () => void;
  onLogout?: () => void;
  logoutLabel?: string;
  className?: string;
}) {
  return (
    <aside aria-label="Chính"
      className={cn('hidden w-[var(--sidebar-width)] shrink-0 flex-col items-center justify-between border-r border-[var(--border-default)] bg-[var(--bg-sidebar)] py-4 md:flex', className)}>
      <div className="flex w-full flex-col items-center gap-6">
        <div aria-hidden className="grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] text-[length:var(--text-headline)] leading-[var(--leading-headline)] font-semibold text-[var(--text-inverse)] shadow-[var(--shadow-sm)]">K</div>
        <nav aria-label="Điều hướng chính" className="flex w-full flex-col items-center gap-2 px-1">
          {items.map((item) => {
            const active = route === item.route;
            return (
              <button key={item.route} type="button" aria-label={item.label}
                aria-current={active ? 'page' : undefined}
                onClick={() => onRoute(item.route)}
                className={cn('flex min-h-14 w-[68px] flex-col items-center justify-center gap-1 rounded-[var(--radius-lg)] px-1 text-[var(--text-secondary)] [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                  active && 'bg-[var(--bg-selected)] text-[var(--primary-900)]')}>
                <span className="relative">
                  <NavIcon route={item.route} />
                  {item.badge ? (
                    <span aria-label={`${item.badge} thông báo chưa đọc`} className="absolute -right-2 -top-1.5 grid h-5 min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium text-[var(--text-inverse)]">{item.badge}</span>
                  ) : null}
                </span>
                <span className="max-w-full truncate text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium">{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
      <div className="flex w-full flex-col items-center gap-1 border-t border-[var(--border-default)] px-1 pt-3">
        <button type="button" onClick={onProfile} disabled={!onProfile}
          aria-label={`Hồ sơ cá nhân (${profileName})`}
          className="flex flex-col items-center gap-1 rounded-[var(--radius-lg)] px-1 py-1 disabled:cursor-default enabled:hover:bg-[var(--bg-hover)]">
          <span aria-hidden className="grid size-9 place-items-center rounded-full bg-[var(--avatar-sage)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium text-[var(--primary-900)]">
            {profileName.trim().split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? '').join('') || '?'}
          </span>
          <span className="max-w-full truncate text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium text-[var(--text-secondary)]">Hồ sơ</span>
        </button>
        {onLogout && (
          <button type="button" onClick={onLogout} aria-label={logoutLabel}
            className="min-h-8 rounded-[var(--radius-sm)] px-2 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">
            {logoutLabel}
          </button>
        )}
      </div>
    </aside>
  );
}
