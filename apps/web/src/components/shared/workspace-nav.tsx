import { cn } from '@/lib/utils';
import { NavIcon } from '@/components/shared/nav-icons';
import type { Route } from '@/lib/routes';

/**
 * Desktop sidebar only. The mobile bottom menu lives in
 * components/layout/mobile-bottom-nav.tsx (S1 floating pill,
 * four destinations with "Sắp có" placeholders); the old
 * capability-gated in-flow bottom nav was retired with it.
 */

/**
 * Desktop sidebar: 88px (`--sidebar-width`, widened from the
 * export's 76px so labels fit at token 12/14; no narrower
 * step-down below 900px), sidebar background, brand 40
 * radius 16, nav items full-width x56 radius 16 with icon 20 /
 * label token 12/14 and gap 8, bottom identity block (avatar
 * 36 + "Hồ sơ") above a border-top. Labels truncate with a
 * full-text `title` so 200% text zoom never overflows the
 * rail; every control keeps its full `aria-label`. Only
 * capability destinations render; the logout control stays as
 * a small labelled button under the identity so no capability
 * is lost to the visual form.
 */
export function DesktopSidebar({ items, route, onRoute, profileName, onProfile, onLogout, logoutLabel = 'Đăng xuất', profileActive = false, className }: {
  items: { route: Route; label: string; badge?: number }[];
  route: Route;
  onRoute: (route: Route) => void;
  profileName: string;
  onProfile?: () => void;
  onLogout?: () => void;
  logoutLabel?: string;
  profileActive?: boolean;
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
                className={cn('flex min-h-14 w-full min-w-0 flex-col items-center justify-center gap-1 rounded-[var(--radius-lg)] px-1 text-[var(--text-secondary)] [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                  active && 'bg-[var(--bg-selected)] text-[var(--primary-900)]')}>
                <span className="relative">
                  <NavIcon route={item.route} />
                  {item.badge ? (
                    <span aria-label={`${item.badge} thông báo chưa đọc`} className="absolute -right-2 -top-1.5 grid h-5 min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-medium text-[var(--text-inverse)]">{item.badge}</span>
                  ) : null}
                </span>
                <span title={item.label} className="max-w-full truncate text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-medium">{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>
      <div className="flex w-full flex-col items-center gap-1 border-t border-[var(--border-default)] px-1 pt-3">
        <button type="button" onClick={onProfile} disabled={!onProfile}
          aria-label={`Hồ sơ cá nhân (${profileName})`}
          aria-current={profileActive ? 'page' : undefined}
          className={cn('flex w-full min-w-0 flex-col items-center gap-1 rounded-[var(--radius-lg)] px-1 py-1 disabled:cursor-default enabled:hover:bg-[var(--bg-hover)]', profileActive && 'bg-[var(--bg-selected)] text-[var(--primary-900)]')}>
          <span aria-hidden className="grid size-9 place-items-center rounded-full bg-[var(--avatar-sage)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium text-[var(--primary-900)]">
            {profileName.trim().split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? '').join('') || '?'}
          </span>
          <span title="Hồ sơ" className="max-w-full truncate text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-medium text-[var(--text-secondary)]">Hồ sơ</span>
        </button>
        {onLogout && (
          <button type="button" onClick={onLogout} aria-label={logoutLabel}
            title={logoutLabel}
            className="coarse-touch-target min-h-8 w-full min-w-0 truncate rounded-[var(--radius-sm)] px-1 text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]">
            {logoutLabel}
          </button>
        )}
      </div>
    </aside>
  );
}
