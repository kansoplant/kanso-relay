/**
 * Human workspace shell (M9 Slice 4 + UI parity Phase 2 + Settings
 * S1): cookie-session nav around the shared ConversationWorkspace
 * and the organisation Settings frame. Global-nav parity is
 * deferred until cookie-session capabilities exist: Dashboard and
 * Directory do not render (no dead buttons), only usable
 * destinations show. Desktop sidebar carries Cài đặt for
 * Owner/Admin; mobile puts the gear (and, once a notifications
 * capability exists, the bell) in the header and keeps only
 * Messages/Monitor in the bottom nav. Profile opens from the
 * avatar. Settings URLs are canonical (/settings/<menu>) via the
 * navigation adapter; Participant/Monitor never see Settings.
 */
import { useMemo } from 'react';
import type { ViewerMode } from '@kanso-relay/shared';
import { Avatar } from '@/components/shared';
import { ConversationWorkspace } from '@/components/shared/conversation-workspace';
import { NavIcon } from '@/components/shared/nav-icons';
import { useHumanAuth } from '@/lib/human-auth';
import {
  humanCookieAdapter, ownerObserverManager,
} from '@/lib/conversation-adapter';
import { publicIdentityApi, ROLE_LABELS } from '@/lib/identity-api';
import type { Route } from '@/lib/routes';
import { SettingsFrame } from '../settings/SettingsFrame';
import { canEnterSettings } from '../settings/settings-navigation';
import { ProfileSecurity } from './ProfileSecurity';
import {
  useWorkspaceNavigation, type HumanRoute,
} from './use-workspace-navigation';

export function HumanWorkspace() {
  const { state, api, signOut, refresh } = useHumanAuth();
  const routing = state.status === 'active' ? state.routing : null;
  const navigation = useWorkspaceNavigation({
    ready: routing !== null,
    role: routing?.role ?? null,
    landing: routing?.landing === 'monitor' ? 'monitor' : 'messages',
    canMessages: routing?.canMessages ?? false,
    canMonitor: routing?.canMonitor ?? false,
  });
  const { route, navigate } = navigation;
  const mode: ViewerMode = route === 'monitor' ? 'monitor' : 'messages';
  const identityApi = useMemo(() => publicIdentityApi(), []);
  const adapter = useMemo(
    () => (routing ? humanCookieAdapter(api, routing) : null),
    [api, routing]);
  const observerManager = useMemo(
    () => (routing?.role === 'owner'
      ? ownerObserverManager(identityApi) : null),
    [identityApi, routing?.role]);

  if (!routing || !adapter) return null;
  const showSettings = canEnterSettings(routing.role);
  // No cookie-session notifications capability yet: the bell slot
  // exists in the header layout but stays hidden (no dead control)
  // until the backend capability lands.
  const showNotifications = false;
  const sidebarNav: Array<{ route: HumanRoute; label: string }> = [
    ...(routing.canMessages
      ? [{ route: 'messages' as const, label: 'Messages' }] : []),
    ...(routing.canMonitor
      ? [{ route: 'monitor' as const, label: 'Monitor' }] : []),
    ...(showSettings
      ? [{ route: 'settings' as const, label: 'Cài đặt' }] : []),
    { route: 'profile', label: 'Profile' },
  ];
  const bottomNav = sidebarNav.filter(
    (item) => item.route === 'messages' || item.route === 'monitor');
  const name = routing.displayName ?? routing.email;
  const navButtonCls = (active: boolean) =>
    `grid min-h-11 min-w-11 place-items-center rounded-[var(--radius-md)] px-2 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] ${active ? 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'}`;

  return (
    <div className="flex h-dvh bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <aside className="hidden w-[var(--sidebar-width)] shrink-0 flex-col items-center border-r border-[var(--border-default)] bg-[var(--bg-surface)] py-4 md:flex">
        <div aria-hidden className="mb-6 grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]">K</div>
        <nav aria-label="Chính" className="flex flex-col gap-1">
          {sidebarNav.map((item) => (
            <button
              key={item.route}
              type="button"
              aria-label={item.label}
              aria-current={route === item.route ? 'page' : undefined}
              onClick={() => navigate(item.route)}
              className={navButtonCls(route === item.route)}
            >
              <NavIcon route={item.route as Route} />
              {item.label}
            </button>
          ))}
        </nav>
        <div className="mt-auto flex flex-col items-center gap-2 px-1 text-center">
          <Avatar name={name} size="sm" />
          <span className="max-w-16 truncate text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] text-[var(--text-secondary)]">
            {name}
          </span>
          <button
            type="button"
            onClick={() => void signOut()}
            className="min-h-11 rounded-[var(--radius-md)] px-2 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            Log out
          </button>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex min-h-14 items-center gap-[var(--space-2)] border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-4)] md:hidden">
          <div aria-hidden className="grid size-9 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]">K</div>
          <span className="min-w-0 flex-1 truncate font-semibold">KANSO Relay</span>
          {showNotifications && (
            <button
              type="button"
              aria-label="Thông báo"
              className="grid min-h-11 min-w-11 place-items-center rounded-[var(--radius-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              <NavIcon route="notifications" />
            </button>
          )}
          {showSettings && (
            <button
              type="button"
              aria-label="Cài đặt"
              aria-current={route === 'settings' ? 'page' : undefined}
              onClick={() => navigate('settings')}
              className={`grid min-h-11 min-w-11 place-items-center rounded-[var(--radius-md)] ${route === 'settings' ? 'bg-[var(--bg-selected)] text-[var(--primary-900)]' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'}`}
            >
              <NavIcon route="settings" />
            </button>
          )}
          <button
            type="button"
            aria-label="Profile"
            aria-current={route === 'profile' ? 'page' : undefined}
            onClick={() => navigate('profile')}
            className="grid min-h-11 min-w-11 place-items-center rounded-[var(--radius-md)] hover:bg-[var(--bg-hover)]"
          >
            <Avatar name={name} size="sm" />
          </button>
        </header>
        <main className="min-h-0 flex-1">
          {route === 'settings' && routing.role ? (
            <SettingsFrame
              role={routing.role}
              api={identityApi}
              section={navigation.section}
              onSelectSection={navigation.navigateSection}
              onBackToMenu={navigation.backToSettingsMenu}
            />
          ) : route === 'profile' ? (
            <div className="h-full overflow-y-auto">
              <section className="mx-auto max-w-xl p-[var(--space-6)]">
                <div className="rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-6)]">
                  <Avatar name={name} size="lg" />
                  <h1 className="mt-[var(--space-4)] text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold">
                    {name}
                  </h1>
                  <p className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
                    {routing.email}
                    {routing.role ? ` · ${ROLE_LABELS[routing.role]}` : ''}
                  </p>
                  <ProfileSecurity />
                  <button
                    type="button"
                    onClick={() => void signOut()}
                    className="mt-[var(--space-4)] min-h-11 rounded-[var(--radius-md)] px-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  >
                    Log out
                  </button>
                </div>
              </section>
            </div>
          ) : (
            <ConversationWorkspace adapter={adapter} mode={mode}
              identityKey={`human-cookie:${routing.userId}:${routing.organizationId ?? ''}:${routing.role ?? ''}`}
              observerManager={observerManager}
              selfName={name}
              selfRole={routing.role ? ROLE_LABELS[routing.role] : 'Human'}
              onIdentityLost={() => void refresh()} />
          )}
        </main>
        {bottomNav.length > 0 && (
          <nav
            aria-label="Chính"
            className="flex border-t border-[var(--border-default)] bg-[var(--bg-surface)] md:hidden"
          >
            {bottomNav.map((item) => (
              <button
                key={item.route}
                type="button"
                aria-label={item.label}
                aria-current={route === item.route ? 'page' : undefined}
                onClick={() => navigate(item.route)}
                className={`flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 px-0.5 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] ${route === item.route ? 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]' : 'text-[var(--text-secondary)]'}`}
              >
                <NavIcon route={item.route as Route} />
                {item.label}
              </button>
            ))}
          </nav>
        )}
      </div>
    </div>
  );
}
