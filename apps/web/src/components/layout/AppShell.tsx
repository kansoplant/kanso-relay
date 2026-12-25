import type { ReactNode } from 'react';
import { NavIcon } from '@/components/shared/nav-icons';
import { Avatar } from '@/components/shared/avatar';
import { DesktopSidebar } from '@/components/shared/workspace-nav';
import { NAV_ITEMS, type Route } from '@/lib/routes';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/utils';
import {
  AppShellFrame, MOBILE_HEADER_BUTTON_CLASS,
} from './app-shell-frame';
import { bottomNavDestinations } from './mobile-bottom-nav';

/**
 * Legacy dashboard/admin shell (S1 frame): desktop sidebar as
 * before; mobile floating header (bell/gear/profile) + floating
 * bottom menu with all four destinations. Dashboard has no real
 * route in this shell yet, so it is the "Sắp có" placeholder;
 * Messenger/Monitor/Danh bạ navigate for real. Screens render
 * only the outlet.
 */
export function AppShell({ route, onNavigate, children, notificationUnread = 0, outletClassName }: {
  route: Route; onNavigate: (route: Route) => void; children: ReactNode;
  notificationUnread?: number;
  outletClassName?: string;
}) {
  const { me, logout } = useAuth();
  const profileName = me?.displayName ?? me?.handle ?? 'Quản trị';
  return (
    <AppShellFrame
      sidebar={(
        <DesktopSidebar route={route} onRoute={onNavigate}
          items={NAV_ITEMS.map((item) => ({
            route: item.route, label: item.label,
            badge: item.route === 'notifications'
              ? notificationUnread : undefined,
          }))}
          profileName={profileName}
          onProfile={() => onNavigate('profile')} onLogout={logout} />
      )}
      headerTitle={NAV_ITEMS.find((n) => n.route === route)?.label ?? 'KANSO Relay'}
      headerActions={(
        <>
          <button type="button" onClick={() => onNavigate('notifications')}
            aria-label={notificationUnread
              ? `Thông báo, ${notificationUnread} thông báo chưa đọc`
              : 'Thông báo'}
            aria-current={route === 'notifications' ? 'page' : undefined}
            className={cn(MOBILE_HEADER_BUTTON_CLASS,
              route === 'notifications'
                && 'bg-[var(--bg-selected)] text-[var(--primary-900)]')}>
            <NavIcon route="notifications" />
            {notificationUnread ? (
              <span aria-hidden className="absolute right-0 top-0 grid min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[12px] leading-[14px] font-semibold text-[var(--text-inverse)]">
                {notificationUnread}
              </span>
            ) : null}
          </button>
          <button type="button" onClick={() => onNavigate('settings')}
            aria-label="Cài đặt"
            aria-current={route === 'settings' ? 'page' : undefined}
            className={cn(MOBILE_HEADER_BUTTON_CLASS,
              route === 'settings'
                && 'bg-[var(--bg-selected)] text-[var(--primary-900)]')}>
            <NavIcon route="settings" />
          </button>
          <button type="button" onClick={() => onNavigate('profile')}
            aria-label="Hồ sơ cá nhân"
            aria-current={route === 'profile' ? 'page' : undefined}
            className={MOBILE_HEADER_BUTTON_CLASS}>
            <Avatar name={profileName} size="sm" />
          </button>
        </>
      )}
      destinations={bottomNavDestinations({
        messages: 'messages', monitor: 'monitor', directory: 'directory',
      })}
      activeRoute={route}
      outletClassName={outletClassName}
      onNavigate={onNavigate}
    >
      {children}
    </AppShellFrame>
  );
}
