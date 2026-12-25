/**
 * Mobile bottom menu (Settings/Profile visual S1, Owner chốt
 * 24/12/2026 mục 0 + chốt 6): floating pill, always the same four
 * destinations — Dashboard / Messenger / Monitor / Danh bạ — in
 * every shell and capability state. A destination without a real
 * route/capability yet opens a plain "Sắp có" page inside the
 * outlet (Owner refinement 25/12/2026): the button itself carries
 * only icon + name so all four items stay balanced, and the
 * coming-soon wording lives on that page, not on the button.
 * No fake numbers/badges. When the real route lands, the item
 * becomes real navigation and the menu frame does not change.
 *
 * Geometry (plan mục 0): min-height 64px, so the menu may
 * grow at 200% text zoom instead of clipping a label;
 * the measured height is published as --mobile-menu-height and
 * every stacked offset (toast, read-only footer, outlet and
 * timeline end padding) follows it instead of a fixed 64px,
 * 12px from left/right, 12px + safe-area-inset-bottom from the
 * bottom, radius 32px, white 85% + backdrop blur 16px, 1px border,
 * light shadow; four equal items, touch target >=44x56px, icon
 * 22px, label 11/14 under the icon (2px gap). Selected/hover
 * state is deliberately quiet (Owner 25/12/2026): no filled
 * pill — the icon stroke thickens, the label turns semibold and
 * the colour deepens to --primary-900; hover only deepens the
 * colour.
 */
import { useRef } from 'react';
import { cn } from '@/lib/utils';
import type { Route } from '@/lib/routes';
import { useMeasuredHeightVar } from './use-measured-height-var';

export type BottomNavId = 'dashboard' | 'messages' | 'monitor' | 'directory';

export interface BottomNavDestination {
  id: BottomNavId;
  label: string;
  /** Real route in this shell; absent = "Sắp có" page. */
  route?: Route;
}

export const BOTTOM_NAV_LABELS: Record<BottomNavId, string> = {
  dashboard: 'Dashboard',
  messages: 'Messenger',
  monitor: 'Monitor',
  directory: 'Danh bạ',
};

/**
 * The fixed four destinations. `real` names the destinations this
 * shell can actually open; every other destination opens the
 * "Sắp có" page (never hidden, never a status dot).
 */
export function bottomNavDestinations(
  real: Partial<Record<BottomNavId, Route>>,
): BottomNavDestination[] {
  return (Object.keys(BOTTOM_NAV_LABELS) as BottomNavId[]).map((id) => ({
    id,
    label: BOTTOM_NAV_LABELS[id],
    route: real[id],
  }));
}

const ICONS: Record<BottomNavId, React.ReactNode> = {
  dashboard: (
    <>
      <rect x="3" y="3" width="8" height="8" rx="2" />
      <rect x="13" y="3" width="8" height="8" rx="2" />
      <rect x="3" y="13" width="8" height="8" rx="2" />
      <rect x="13" y="13" width="8" height="8" rx="2" />
    </>
  ),
  messages: <path d="M4 5h16v11H9l-5 4z" />,
  monitor: (
    <>
      <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  directory: (
    <>
      <circle cx="9" cy="8" r="3" />
      <path d="M3 20c1-4 11-4 12 0M16 5a3 3 0 0 1 0 6M18 14c2 1 3 3 3 6" />
    </>
  ),
};

export const COMING_SOON_TEXT = 'Mục này sắp có, chưa mở.';

export function MobileBottomNav({
  destinations, activeRoute, activePlaceholderId, onNavigate,
  onPlaceholder,
}: {
  destinations: BottomNavDestination[];
  activeRoute: Route | null;
  activePlaceholderId?: BottomNavId | null;
  onNavigate: (route: Route) => void;
  onPlaceholder?: (item: BottomNavDestination) => void;
}) {
  const navRef = useRef<HTMLElement | null>(null);
  useMeasuredHeightVar(navRef, '--mobile-menu-height');
  return (
    <nav
      ref={navRef}
      aria-label="Chính"
      data-mobile-bottom-nav
      className="fixed inset-x-3 bottom-[calc(12px+env(safe-area-inset-bottom))] z-[var(--z-mobile-menu)] flex min-h-16 items-stretch gap-1 rounded-[32px] border border-[var(--border-default)] bg-[var(--bg-surface-translucent)] p-1 shadow-[var(--shadow-md)] backdrop-blur-[16px] md:hidden"
    >
      {destinations.map((item) => {
        const placeholder = !item.route;
        const active = placeholder
          ? item.id === activePlaceholderId
          : item.route === activeRoute && !activePlaceholderId;
        return (
          <button
            key={item.id}
            type="button"
            aria-label={item.label}
            aria-current={active ? 'page' : undefined}
            onClick={() => {
              if (placeholder) onPlaceholder?.(item);
              else onNavigate(item.route as Route);
            }}
            className={cn(
              'flex min-h-14 min-w-11 flex-1 flex-col items-center justify-center gap-[2px] rounded-[24px] px-1 py-1',
              'focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
              '[transition:var(--transition-interactive)]',
              active
                ? 'font-semibold text-[var(--primary-900)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            )}
          >
            <svg
              aria-hidden
              viewBox="0 0 24 24"
              className="size-[22px] shrink-0"
              fill="none"
              stroke="currentColor"
              strokeWidth={active ? 2.4 : 1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              {ICONS[item.id]}
            </svg>
            <span className="max-w-full text-center text-[11px] leading-[14px] [overflow-wrap:anywhere]">
              {item.label}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
