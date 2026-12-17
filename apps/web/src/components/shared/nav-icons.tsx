import type { ReactNode } from 'react';
import type { Route } from '@/lib/routes';

/** One line-icon set for the six shell destinations. No emoji icons. */
export const NAV_ICONS: Record<Route, ReactNode> = {
  messages: <path d="M4 5h16v11H9l-5 4z" />,
  monitor: (<><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></>),
  directory: (<><circle cx="9" cy="8" r="3" /><path d="M3 20c1-4 11-4 12 0M16 5a3 3 0 0 1 0 6M18 14c2 1 3 3 3 6" /></>),
  notifications: <path d="M18 16H6c2-2 2-5 2-8a4 4 0 0 1 8 0c0 3 0 6 2 8zM10 20a2 2 0 0 0 4 0" />,
  settings: (<><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2" /></>),
  profile: (<><circle cx="12" cy="8" r="4" /><path d="M4 21c1-5 15-5 16 0" /></>),
};

export function NavIcon({ route }: { route: Route }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-size-md)]"
      fill="none" stroke="currentColor" strokeWidth="1.75">
      {NAV_ICONS[route]}
    </svg>
  );
}
