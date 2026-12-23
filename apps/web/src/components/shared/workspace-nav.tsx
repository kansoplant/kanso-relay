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
