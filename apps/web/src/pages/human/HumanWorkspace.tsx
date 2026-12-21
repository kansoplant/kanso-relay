/**
 * Human workspace shell (M9 Slice 4 + UI parity Phase 2): cookie
 * session nav/settings/profile around the shared
 * ConversationWorkspace — same FilterTabs, right rail
 * Info/Documents/Activity and newest-first server order as the
 * kv_ viewer. Search/unread/notifications/directory have no
 * cookie capability, so they do not render (no dead controls).
 * Observer management exists only here, Owner-only, via the
 * cookie OwnerObserverManager.
 */
import { useMemo, useState } from 'react';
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
import { MembersPage } from '../settings/MembersPage';
import { ProfileSecurity } from './ProfileSecurity';

type HumanRoute = 'messages' | 'monitor' | 'settings' | 'profile';

export function HumanWorkspace() {
  const { state, api, signOut, refresh } = useHumanAuth();
  const routing = state.status === 'active' ? state.routing : null;
  const [routeChoice, setRoute] = useState<HumanRoute | null>(null);
  const route: HumanRoute = routeChoice
    ?? (routing?.landing === 'monitor' ? 'monitor' : 'messages');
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
  const nav: Array<{ route: HumanRoute; label: string }> = [
    ...(routing.canMessages
      ? [{ route: 'messages' as const, label: 'Messages' }] : []),
    ...(routing.canMonitor
      ? [{ route: 'monitor' as const, label: 'Monitor' }] : []),
    ...(routing.role === 'owner' || routing.role === 'admin'
      ? [{ route: 'settings' as const, label: 'Settings' }] : []),
    { route: 'profile', label: 'Profile' },
  ];
  const name = routing.displayName ?? routing.email;

  return (
    <div className="flex h-dvh bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <aside className="hidden w-[var(--sidebar-width)] shrink-0 flex-col items-center border-r border-[var(--border-default)] bg-[var(--bg-surface)] py-4 md:flex">
        <div aria-hidden className="mb-6 grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]">K</div>
        <nav aria-label="Chính" className="flex flex-col gap-1">
          {nav.map((item) => (
            <button
              key={item.route}
              type="button"
              aria-label={item.label}
              aria-current={route === item.route ? 'page' : undefined}
              onClick={() => setRoute(item.route)}
              className={`grid min-h-11 min-w-11 place-items-center rounded-[var(--radius-md)] px-2 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] ${route === item.route ? 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]' : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'}`}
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
        <main className="min-h-0 flex-1">
          {route === 'settings' ? (
            <div className="h-full overflow-y-auto p-4 sm:p-6">
              <MembersPage
                api={identityApi}
                currentRole={routing.role ?? undefined}
              />
            </div>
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
        <nav
          aria-label="Chính"
          className="flex border-t border-[var(--border-default)] bg-[var(--bg-surface)] md:hidden"
        >
          {nav.map((item) => (
            <button
              key={item.route}
              type="button"
              aria-label={item.label}
              aria-current={route === item.route ? 'page' : undefined}
              onClick={() => setRoute(item.route)}
              className={`flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 px-0.5 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] ${route === item.route ? 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]' : 'text-[var(--text-secondary)]'}`}
            >
              <NavIcon route={item.route as Route} />
              {item.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => void signOut()}
            className="flex min-h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 px-0.5 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] text-[var(--text-secondary)]"
          >
            Log out
          </button>
        </nav>
      </div>
    </div>
  );
}
