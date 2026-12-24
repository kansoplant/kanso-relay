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
 * avatar. URLs are canonical via the navigation adapter
 * (/messenger[/<id>], /monitor[/<id>], /settings/<menu>,
 * /profile); Participant/Monitor never see Settings. Mobile
 * bottom nav is capability-gated: only usable modes render, no
 * empty Dashboard/Danh bạ tabs (V0 contract).
 */
import { useEffect, useMemo, useRef } from 'react';
import type { ViewerMode } from '@kanso-relay/shared';
import { Avatar } from '@/components/shared';
import { ConversationWorkspace } from '@/components/shared/conversation-workspace';
import { NavIcon } from '@/components/shared/nav-icons';
import { DesktopSidebar, WorkspaceMobileNav } from '@/components/shared/workspace-nav';
import { NAV_ITEMS } from '@/lib/routes';
import { useHumanAuth } from '@/lib/human-auth';
import {
  humanAccessFingerprint, ownerObserverManager,
} from '@/lib/conversation-adapter';
import { useHumanCookieAdapter } from './use-human-cookie-adapter';
import { publicIdentityApi, ROLE_LABELS } from '@/lib/identity-api';
import type { Route } from '@/lib/routes';
import { SettingsFrame } from '../settings/SettingsFrame';
import { canEnterSettings } from '../settings/settings-navigation';
import { HumanProfilePage } from './HumanProfilePage';
import { SessionLockOverlay } from './SessionLockOverlay';
import { useSessionActivity } from './use-session-activity';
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
  const locked = routing?.gate === 'session_locked_inactivity';
  const workspaceRef = useRef<HTMLDivElement>(null);
  // React 18 does not apply the `inert` prop (it is React 19+),
  // so toggle the attribute/property imperatively: while locked
  // the workspace must be unreachable by keyboard and pointer.
  useEffect(() => {
    const node = workspaceRef.current;
    if (!node) return;
    if (locked) {
      node.setAttribute('inert', '');
      (node as HTMLElement & { inert?: boolean }).inert = true;
    } else {
      node.removeAttribute('inert');
      (node as HTMLElement & { inert?: boolean }).inert = false;
    }
  }, [locked]);
  // Genuine input only; polls never count as activity (ADR-0028).
  useSessionActivity(api, routing?.gate === 'ok', () => void refresh());
  const mode: ViewerMode = route === 'monitor' ? 'monitor' : 'messages';
  const identityApi = useMemo(() => publicIdentityApi(), []);
  // Layer 2: adapter identity follows the access primitives
  // only; an unchanged 30s poll must not rebuild it.
  const adapter = useHumanCookieAdapter(api, routing);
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
      ? [{ route: 'messages' as const, label: 'Messenger' }] : []),
    ...(routing.canMonitor
      ? [{ route: 'monitor' as const, label: 'Monitor' }] : []),
    ...(showSettings
      ? [{ route: 'settings' as const, label: 'Cài đặt' }] : []),
    { route: 'profile', label: 'Hồ sơ' },
  ];
  // Capability variant (chốt 2026-12-21): Dashboard/Danh bạ have
  // no cookie capability yet, so only usable modes render in the
  // bottom nav; gear/avatar live in the mobile header.
  const bottomNav = NAV_ITEMS.filter((item) =>
    (item.route === 'messages' && routing.canMessages)
    || (item.route === 'monitor' && routing.canMonitor));
  const name = routing.displayName ?? routing.email;
  // Thread view on mobile is full-screen (khung-chat export):
  // brand header + bottom nav return on the list screen.
  const inThread = (route === 'messages' || route === 'monitor')
    && !!navigation.threadId;

  return (
    <>
    <div
      ref={workspaceRef}
      aria-hidden={locked || undefined}
      className="flex h-dvh bg-[var(--bg-canvas)] text-[var(--text-primary)]"
    >
      <DesktopSidebar route={route as Route}
        onRoute={(next) => navigate(next as HumanRoute)}
        items={sidebarNav.filter((item) => item.route !== 'profile')
          .map((item) => ({ route: item.route as Route, label: item.label }))}
        profileName={name} onProfile={() => navigate('profile')}
        onLogout={() => void signOut()} />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className={`${inThread ? 'hidden' : 'flex'} min-h-14 items-center gap-[var(--space-2)] border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-4)] pt-[env(safe-area-inset-top)] md:hidden`}>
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
            aria-label="Hồ sơ cá nhân"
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
            <HumanProfilePage api={identityApi} />
          ) : (
            <ConversationWorkspace adapter={adapter} mode={mode}
              selectedThreadId={navigation.threadId}
              onSelectThread={navigation.selectThread}
              onThreadUnavailable={navigation.threadUnavailable}
              identityKey={`human-cookie:${routing.userId}:${routing.organizationId ?? ''}:${routing.role ?? ''}`}
              accessKey={humanAccessFingerprint(routing)}
              observerManager={observerManager}
              selfName={name}
              selfRole={routing.role ? ROLE_LABELS[routing.role] : 'Human'}
              onIdentityLost={() => void refresh()} />
          )}
        </main>
        {!inThread && (
        <WorkspaceMobileNav route={route as Route} unread={0}
          items={bottomNav}
          onRoute={(next) => navigate(next as HumanRoute)} />
        )}
      </div>
    </div>
    {locked && (
      <SessionLockOverlay
        onUnlock={async (code, method) => {
          try {
            await api.unlock(code, method);
          } catch {
            return false;
          }
          await refresh();
          return true;
        }}
        onSignOut={() => void signOut()}
      />
    )}
    </>
  );
}
