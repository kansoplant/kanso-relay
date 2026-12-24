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
 * URL state. SettingsFrame wires onSelect/activeId to the
 * navigation adapter (canonical /settings/<menu> paths).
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
                  'coarse-touch-target flex min-h-[var(--touch-target-min)] md:min-h-8 w-full items-center gap-[var(--space-3)] rounded-[var(--radius-sm)] px-[var(--space-3)] py-[var(--space-2)] text-left',
                  'text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium',
                  'focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
                  'disabled:cursor-not-allowed disabled:bg-[var(--state-disabled-bg)] disabled:text-[var(--state-disabled-text)]',
                  active
                    ? 'bg-[var(--bg-selected)] font-medium text-[var(--primary-900)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                )}
              >
                {item.icon}
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
                {item.badge !== undefined && (
                  <span className="rounded-[var(--radius-xs)] bg-[var(--bg-subtle)] px-[var(--space-2)] py-0.5 text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-medium text-[var(--text-secondary)]">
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
