import { cn } from '@/lib/utils';
import { NavIcon } from '@/components/shared/nav-icons';
import { NAV_ITEMS, type NavItem, type Route } from '@/lib/routes';


/** Mobile bottom navigation with unread badge. */
export function WorkspaceMobileNav({ route, unread, onRoute, items = NAV_ITEMS }: {
  route: Route;
  unread: number;
  onRoute: (route: Route) => void;
  /** Capability-gated destinations; no empty/dead tabs. */
  items?: NavItem[];
}) {
  return (
    <nav aria-label="Chính"
      className="flex border-t border-[var(--border-default)] bg-[var(--bg-surface)] md:hidden">
      {items.map((item) => (
        <button key={item.route} type="button"
          aria-label={item.route === 'notifications' && unread
            ? `Notifications, ${unread} thông báo chưa đọc`
            : item.label}
          aria-current={route === item.route ? 'page' : undefined}
          onClick={() => onRoute(item.route)}
          className={cn(
            'flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 px-0.5 text-[var(--text-secondary)]',
            route === item.route &&
              'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]')}>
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
            {item.label}
          </span>
        </button>
      ))}
    </nav>
  );
}
