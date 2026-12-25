/**
 * Shared app frame (Settings/Profile visual S1, plan mục 0 +
 * chốt 2/6): one frame for every screen and all three shells —
 * (a) human cookie-session, (b) kv_ viewer token, (c) legacy
 * dashboard/admin. Desktop keeps the sidebar exactly as before;
 * mobile gets a floating header and the floating bottom menu
 * (MobileBottomNav), and each screen renders only the outlet
 * content in between. Screens never rebuild their own header/menu.
 *
 * Mobile geometry (plan mục 0): header floats 12px from left/right
 * with 8px + safe-area-inset-top above it, 56px header zone,
 * round/pill 44px controls on white 85% + blur; outlet content
 * scrolls under the blurred layers with head padding
 * >= header + safe-area + 8px and end padding
 * >= measured menu height (--mobile-menu-height, 64px
 * minimum, grows at 200% text) + 12 + safe-area + 16px, mirrored into
 * scroll-padding-bottom so keyboard focus is never covered.
 * Chat screens add the read-only footer pill above the menu
 * (conversation-workspace), whose own timeline padding adds the
 * 8 + 44 footer terms. Layer order: content z-0 < header z-30 <
 * read-only footer z-40 < bottom menu z-50 < toast z-60 <
 * dialog/drawer/session-lock z-70+.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import type { Route } from '@/lib/routes';
import {
  COMING_SOON_TEXT, MobileBottomNav, type BottomNavDestination,
} from './mobile-bottom-nav';

/** Outlet head/end padding on mobile (plan mục 0 formulas). */
export const MOBILE_OUTLET_CLASS = [
  'pt-[calc(8px+env(safe-area-inset-top)+56px+8px)]',
  'pb-[calc(var(--mobile-menu-height)+12px+env(safe-area-inset-bottom)+16px)]',
  '[scroll-padding-bottom:calc(var(--mobile-menu-height)+12px+env(safe-area-inset-bottom)+16px)]',
  'md:pt-0 md:pb-0 md:[scroll-padding-bottom:0px]',
].join(' ');

/** In a chat thread the read-only footer + menu stack over the
 *  timeline (its own end-padding formula), so the outlet drops
 *  the generic menu end padding instead of double-counting it. */
export const CHAT_THREAD_OUTLET_CLASS =
  'pb-0 [scroll-padding-bottom:0px] md:pb-0';

/** Round 44px floating-header control (bell/gear/avatar slot). */
export const HEADER_ROUND_BUTTON_CLASS = [
  'relative grid size-11 shrink-0 place-items-center rounded-full',
  'border border-[var(--border-default)] bg-[var(--bg-surface-translucent)]',
  'text-[var(--text-secondary)] shadow-[var(--shadow-sm)]',
  'backdrop-blur-[16px] hover:bg-[var(--bg-hover)]',
  'focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
].join(' ');

export function MobileAppHeader({ title, actions }: {
  title: string;
  /** Bell / settings gear / profile avatar, capability-gated. */
  actions?: ReactNode;
}) {
  return (
    <header
      data-mobile-app-header
      className="fixed inset-x-3 top-[calc(8px+env(safe-area-inset-top))] z-[var(--z-mobile-header)] flex h-14 items-center gap-2 md:hidden"
    >
      {/* Logo mark only at the left; the screen title sits
          beside it (Owner 25/12/2026) instead of the app name. */}
      <div className="flex h-11 min-w-0 items-center gap-2.5">
        <span
          aria-hidden
          className="grid size-9 shrink-0 place-items-center rounded-full bg-[var(--action-primary)] font-bold text-[var(--text-inverse)] shadow-[var(--shadow-sm)]"
        >
          K
        </span>
        <span
          data-mobile-header-title
          className="min-w-0 truncate text-[length:var(--text-title3)] leading-[var(--leading-title3)] font-semibold tracking-[-0.01em] text-[var(--text-primary)]"
        >
          {title}
        </span>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {actions}
      </div>
    </header>
  );
}

export function AppShellFrame({
  sidebar, headerTitle, headerActions, destinations, activeRoute,
  onNavigate, children, outletClassName,
}: {
  /** Desktop sidebar (hidden below md by the sidebar itself). */
  sidebar: ReactNode;
  headerTitle: string;
  headerActions?: ReactNode;
  destinations: BottomNavDestination[];
  activeRoute: Route | null;
  onNavigate: (route: Route) => void;
  /** Screen outlet: the only part each screen renders. */
  children: ReactNode;
  outletClassName?: string;
}) {
  const [comingSoon, setComingSoon] =
    useState<BottomNavDestination | null>(null);
  useEffect(() => { setComingSoon(null); }, [activeRoute, headerTitle]);
  return (
    <div className="flex h-dvh bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {sidebar}
      <div className="relative flex min-w-0 flex-1 flex-col">
        <MobileAppHeader title={comingSoon?.label ?? headerTitle} actions={headerActions} />
        <main
          data-shell-outlet
          className={cn(
            'min-h-0 flex-1', MOBILE_OUTLET_CLASS, outletClassName,
          )}
        >
          {comingSoon ? (
            <section data-coming-soon className="grid h-full place-items-center px-6 text-center">
              <div className="grid max-w-xs gap-2">
                <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">
                  {comingSoon.label}
                </h1>
                <p className="text-[var(--text-secondary)]">{COMING_SOON_TEXT}</p>
              </div>
            </section>
          ) : children}
        </main>
        <MobileBottomNav
          destinations={destinations}
          activeRoute={activeRoute}
          activePlaceholderId={comingSoon?.id ?? null}
          onNavigate={(route) => { setComingSoon(null); onNavigate(route); }}
          onPlaceholder={setComingSoon}
        />
      </div>
    </div>
  );
}

/** Back-compat alias for the floating-header control class. */
export const MOBILE_HEADER_BUTTON_CLASS = HEADER_ROUND_BUTTON_CLASS;
