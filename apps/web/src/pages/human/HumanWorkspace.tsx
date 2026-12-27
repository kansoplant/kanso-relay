/**
 * Human workspace shell (cookie-session) on the shared S1 app
 * frame: desktop sidebar as before; mobile floating header
 * (settings gear for Owner/Admin, profile avatar; the bell stays
 * hidden until a cookie notifications capability exists) and the
 * floating bottom menu with all four destinations. Dashboard and
 * Danh bạ have no cookie-session route yet, so they render as
 * "Sắp có" placeholders (Owner chốt 24/12/2026 chốt 6) instead of
 * being hidden; Messenger/Monitor navigate only with the real
 * capability, otherwise they are placeholders too. URLs are
 * canonical via the navigation adapter (/messenger[/<id>],
 * /monitor[/<id>], /settings/<menu>, /profile);
 * Participant/Monitor never see Settings.
 */
import { useEffect, useMemo, useRef } from 'react';
import type { ViewerMode } from '@kanso-relay/shared';
import { Avatar } from '@/components/shared';
import { ConversationWorkspace } from '@/components/shared/conversation-workspace';
import { NavIcon } from '@/components/shared/nav-icons';
import { DesktopSidebar } from '@/components/shared/workspace-nav';
import {
  AppShellFrame, CHAT_THREAD_OUTLET_CLASS, MOBILE_HEADER_BUTTON_CLASS,
} from '@/components/layout/app-shell-frame';
import { bottomNavDestinations } from '@/components/layout/mobile-bottom-nav';
import { cn } from '@/lib/utils';
import { useHumanAuth } from '@/lib/human-auth';
import {
  humanAccessFingerprint, ownerObserverManager,
  type OwnerNewConversationManager,
} from '@/lib/conversation-adapter';
import { useHumanCookieAdapter } from './use-human-cookie-adapter';
import { publicIdentityApi, ROLE_LABELS } from '@/lib/identity-api';
import type { Route } from '@/lib/routes';
import { SettingsFrame } from '../settings/SettingsFrame';
import { StepUpDialog } from '../settings/StepUpDialog';
import {
  useStepUpCoordinator,
} from '../settings/use-step-up-coordinator';
import { SETTINGS_SECTIONS } from '../settings/settings-navigation';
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
  // New conversation (v0.1, Owner-only): the agent list is
  // the privileged Settings endpoint, so each page load runs
  // through the shared step-up coordinator — a stale 5-minute
  // proof parks that page on the code dialog and retries it
  // once, picker and pagination intact. Delegated
  // admin/member and Monitor-only sessions get no manager.
  const stepUp = useStepUpCoordinator({
    stepUp: (code, method) => api.stepUp(code, method ?? 'totp'),
  });
  const { runWithStepUp } = stepUp;
  const newConversationManager =
    useMemo<OwnerNewConversationManager | null>(() => (
      routing?.role === 'owner' && identityApi.listSettingsAgents
        ? {
          listAgents: (page) => runWithStepUp(
            () => identityApi.listSettingsAgents!(page)),
          createThread: (input) => api.createHumanThread(input),
        }
        : null
    ), [api, identityApi, routing?.role, runWithStepUp]);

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
  // S1 bottom menu: all four destinations always render;
  // Dashboard/Danh bạ (and a mode without capability) are
  // "Sắp có" placeholders, never hidden (chốt 6).
  const destinations = bottomNavDestinations({
    ...(routing.canMessages ? { messages: 'messages' as const } : {}),
    ...(routing.canMonitor ? { monitor: 'monitor' as const } : {}),
  });
  const name = routing.displayName ?? routing.email;

  return (
    <>
    <div
      ref={workspaceRef}
      aria-hidden={locked || undefined}
    >
      <AppShellFrame
        sidebar={(
          <DesktopSidebar route={route as Route}
            onRoute={(next) => navigate(next as HumanRoute)}
            items={sidebarNav.filter((item) => item.route !== 'profile')
              .map((item) => ({ route: item.route as Route, label: item.label }))}
            profileName={name} profileActive={route === 'profile'} onProfile={() => navigate('profile')}
            onLogout={() => void signOut()} />
        )}
        headerTitle={route === 'messages' ? 'Messenger'
          : route === 'monitor' ? 'Monitor'
          : route === 'profile' ? 'Hồ sơ'
          : SETTINGS_SECTIONS.find((s) => s.id === navigation.section)?.label ?? 'Cài đặt'}
        headerActions={(
          <>
            {showNotifications && (
              <button
                type="button"
                aria-label="Thông báo"
                className={MOBILE_HEADER_BUTTON_CLASS}
              >
                <NavIcon route="notifications" />
              </button>
            )}
            {showSettings && (
              <button
                type="button"
                aria-label="Cài đặt"
                title="Cài đặt"
                aria-current={route === 'settings' ? 'page' : undefined}
                onClick={() => navigate('settings')}
                className={cn(MOBILE_HEADER_BUTTON_CLASS,
                  route === 'settings'
                    && 'bg-[var(--bg-selected)] text-[var(--primary-900)]')}
              >
                <NavIcon route="settings" />
              </button>
            )}
            <button
              type="button"
              aria-label="Hồ sơ cá nhân"
              title="Hồ sơ cá nhân"
              aria-current={route === 'profile' ? 'page' : undefined}
              onClick={() => navigate('profile')}
              className={MOBILE_HEADER_BUTTON_CLASS}
            >
              <Avatar name={name} size="sm" />
            </button>
          </>
        )}
        destinations={destinations}
        outletClassName={(route === 'messages' || route === 'monitor')
          && navigation.threadId ? CHAT_THREAD_OUTLET_CLASS : undefined}
        activeRoute={route as Route}
        onNavigate={(next) => navigate(next as HumanRoute)}
      >
          {route === 'settings' && routing.role ? (
            <SettingsFrame
              role={routing.role}
              api={identityApi}
              section={navigation.section}
              onSelectSection={navigation.navigateSection}
              onBackToMenu={navigation.backToSettingsMenu}
              profileName={name}
              profileEmail={routing.email}
              profileRoleLabel={ROLE_LABELS[routing.role]}
              onOpenProfile={() => navigate('profile')}
              onExitSettings={() => navigate(
                routing.canMessages ? 'messages' : 'monitor')}
            />
          ) : route === 'profile' ? (
            <HumanProfilePage
              api={identityApi}
              onBack={() => navigate(
                routing.canMessages ? 'messages' : 'monitor')}
            />
          ) : (
            <ConversationWorkspace adapter={adapter} mode={mode}
              selectedThreadId={navigation.threadId}
              onSelectThread={navigation.selectThread}
              onThreadUnavailable={navigation.threadUnavailable}
              identityKey={`human-cookie:${routing.userId}:${routing.organizationId ?? ''}:${routing.role ?? ''}`}
              accessKey={humanAccessFingerprint(routing)}
              observerManager={observerManager}
              newConversationManager={newConversationManager}
              ownUserId={routing.userId}
              selfName={name}
              selfRole={routing.role ? ROLE_LABELS[routing.role] : 'Human'}
              onIdentityLost={() => void refresh()} />
          )}
      </AppShellFrame>
      <StepUpDialog open={stepUp.open} onClose={stepUp.cancel}
        onSubmit={stepUp.submit} />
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
