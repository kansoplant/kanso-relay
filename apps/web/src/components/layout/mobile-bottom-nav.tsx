/**
 * Mobile bottom menu (Settings/Profile visual S1, Owner chốt
 * 24/12/2026 mục 0 + chốt 6): floating pill, always the same four
 * destinations — Dashboard / Messenger / Monitor / Danh bạ — in
 * every shell and capability state. A destination without a real
 * route/capability in this shell is a placeholder labelled
 * "Sắp có" under its name: it stays in Tab order, carries
 * aria-disabled (never the disabled attribute, so it can still
 * receive focus and activation) and an aria-label naming the
 * destination plus "sắp có, chưa mở"; activating it by touch,
 * Enter or Space shows the toast "Mục này sắp có, chưa mở" and
 * writes the same text into an aria-live="polite" status region
 * without stealing focus. No fake numbers/badges. When the real
 * route lands, the placeholder becomes real navigation and the
 * menu frame does not change.
 *
 * Geometry (plan mục 0): min-height 64px, so the menu may
 * grow at 200% text zoom instead of clipping the "Sắp có" label;
 * the measured height is published as --mobile-menu-height and
 * every stacked offset (toast, read-only footer, outlet and
 * timeline end padding) follows it instead of a fixed 64px,
 * 12px from left/right, 12px + safe-area-inset-bottom from the
 * bottom, radius 32px, white 85% + backdrop blur 16px, 1px border,
 * light shadow; four equal items, touch target >=44x56px, icon
 * 22px, label 11/14 under the icon (2px gap), "Sắp có" 12/14
 * (plan minimum 11/14, preferred 12/14) in --text-secondary, which
 * keeps >=4.5:1 on the translucent white pill in the light theme
 * (the app ships one light theme; the label never uses opacity
 * dimming, so a future dark theme only swaps the token pair).
 * Selected item sits in a grey/selected pill radius 24px around
 * icon + label.
 */
import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import type { Route } from '@/lib/routes';
import { useMeasuredHeightVar } from './use-measured-height-var';

export type BottomNavId = 'dashboard' | 'messages' | 'monitor' | 'directory';

export interface BottomNavDestination {
  id: BottomNavId;
  label: string;
  /** Real route in this shell; absent = placeholder "Sắp có". */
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
 * shell can actually open; every other destination renders as a
 * "Sắp có" placeholder (never hidden, never a status dot).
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

export const PLACEHOLDER_TOAST = 'Mục này sắp có, chưa mở';

export function MobileBottomNav({ destinations, activeRoute, onNavigate }: {
  destinations: BottomNavDestination[];
  /** Route currently shown; null when no menu item is selected. */
  activeRoute: Route | null;
  onNavigate: (route: Route) => void;
}) {
  const navRef = useRef<HTMLElement | null>(null);
  // Real height (grows at 200% text) drives toast/footer/
  // outlet offsets via --mobile-menu-height.
  useMeasuredHeightVar(navRef, '--mobile-menu-height');
  const [toast, setToast] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const showPlaceholderToast = () => {
    // Re-set even when the same text is already shown so the
    // aria-live region announces every activation.
    setToast(null);
    requestAnimationFrame(() => setToast(PLACEHOLDER_TOAST));
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setToast(null), 3200);
  };

  return (
    <>
      <nav
        ref={navRef}
        aria-label="Chính"
        data-mobile-bottom-nav
        className="fixed inset-x-3 bottom-[calc(12px+env(safe-area-inset-bottom))] z-[var(--z-mobile-menu)] flex min-h-16 items-stretch gap-1 rounded-[32px] border border-[var(--border-default)] bg-[var(--bg-surface-translucent)] p-1 shadow-[var(--shadow-md)] backdrop-blur-[16px] md:hidden"
      >
        {destinations.map((item) => {
          const placeholder = !item.route;
          const active = !placeholder && item.route === activeRoute;
          return (
            <button
              key={item.id}
              type="button"
              aria-label={placeholder
                ? `${item.label}, sắp có, chưa mở`
                : item.label}
              aria-disabled={placeholder || undefined}
              aria-current={active ? 'page' : undefined}
              onClick={() => {
                if (placeholder) showPlaceholderToast();
                else onNavigate(item.route as Route);
              }}
              className={cn(
                'flex min-h-14 min-w-11 flex-1 flex-col items-center justify-center gap-[2px] rounded-[24px] px-1 py-1',
                'focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
                '[transition:var(--transition-interactive)]',
                active
                  ? 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
              )}
            >
              <svg
                aria-hidden
                viewBox="0 0 24 24"
                className="size-[22px] shrink-0"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                {ICONS[item.id]}
              </svg>
              <span className="max-w-full text-center text-[11px] leading-[14px] [overflow-wrap:anywhere]">
                {item.label}
              </span>
              {placeholder && (
                <span className="max-w-full text-center text-[12px] leading-[14px] font-medium text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                  Sắp có
                </span>
              )}
            </button>
          );
        })}
      </nav>
      {/* Toast above the menu (z-toast 60 > menu 50); the same
          node is the polite live region, so screen readers hear
          the notice without focus moving. */}
      <div
        role="status"
        aria-live="polite"
        data-placeholder-toast
        className={cn(
          'pointer-events-none fixed inset-x-3 bottom-[calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height)+8px)] z-[var(--z-toast)] flex justify-center md:hidden',
          !toast && 'sr-only',
        )}
      >
        {toast && (
          <p className="rounded-[var(--radius-md)] bg-[var(--text-primary)] px-4 py-3 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-inverse)] shadow-[var(--shadow-md)]">
            {toast}
          </p>
        )}
      </div>
    </>
  );
}
