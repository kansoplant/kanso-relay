import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface SettingsNavItem {
  id: string;
  label: string;
  icon?: ReactNode;
  /**
   * Real count from the screen. Rendered whenever defined (including
   * 0); pass undefined to hide. Never invent a badge number here.
   */
  badge?: number;
  /** Screen-reader text for the badge, e.g. "3 lời mời đang chờ". */
  badgeLabel?: string;
  disabled?: boolean;
}

export interface SettingsNavProps {
  items: SettingsNavItem[];
  activeId: string;
  onSelect: (id: string) => void;
  ariaLabel?: string;
  className?: string;
}

/**
 * Presentational settings menu column only: no router, no hash, no
 * URL state. The Settings slice wires onSelect/activeId to its outer
 * navigation adapter (?view=settings&section=…); until then this is
 * exercised with simulated items in tests, not a live screen.
 */
function SettingsNav({
  items,
  activeId,
  onSelect,
  ariaLabel = 'Cài đặt',
  className,
}: SettingsNavProps) {
  return (
    <nav aria-label={ariaLabel} className={className}>
      <ul className="flex flex-col gap-[var(--space-1)]">
        {items.map((item) => {
          const active = item.id === activeId;
          return (
            <li key={item.id}>
              <button
                type="button"
                aria-current={active ? 'page' : undefined}
                disabled={item.disabled}
                onClick={() => onSelect(item.id)}
                className={cn(
                  'flex min-h-[var(--touch-target-min)] w-full items-center gap-[var(--space-2)] rounded-[var(--radius-md)] px-[var(--space-3)] text-left',
                  'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)]',
                  'focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
                  'disabled:cursor-not-allowed disabled:opacity-50',
                  active
                    ? 'bg-[var(--bg-selected)] font-medium text-[var(--primary-900)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                {item.icon}
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.badge !== undefined && (
                  <span className="rounded-[var(--radius-pill)] bg-[var(--bg-subtle)] px-[var(--space-2)] py-[var(--space-1)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium text-[var(--text-secondary)]">
                    {item.badgeLabel ? (
                      <>
                        <span className="sr-only">{item.badgeLabel}</span>
                        <span aria-hidden="true">{item.badge}</span>
                      </>
                    ) : (
                      item.badge
                    )}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export { SettingsNav };
