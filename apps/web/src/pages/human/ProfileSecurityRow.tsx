/**
 * One security divider row (visual S4 export): title 13/18/600
 * + description 13/18; desktop shows a height-36 subtle button
 * on the right, mobile the whole row is tappable with a 20px
 * chevron. One real button serves both so the accessible name
 * and expanded state stay single. Rows without an action
 * (Google-only password) render as plain text, no dead control.
 */
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { profileBodyTextCls, profileRowTitleCls } from './profile-classes';

export function ProfileSecurityRow({
  title, badge, description, actionLabel, expanded, onToggle,
  children,
}: {
  title: string;
  badge?: ReactNode;
  description: string;
  /** Omit for a read-only row with no control. */
  actionLabel?: string;
  expanded?: boolean;
  onToggle?: () => void;
  children?: ReactNode;
}) {
  const heading = (
    <span className="min-w-0 flex-1">
      <span className="flex flex-wrap items-center gap-2">
        <span className={profileRowTitleCls}>{title}</span>
        {badge}
      </span>
      <span className={cn('mt-0.5 block', profileBodyTextCls)}>
        {description}
      </span>
    </span>
  );
  return (
    <div>
      {actionLabel && onToggle ? (
        <button
          type="button"
          aria-label={actionLabel}
          aria-expanded={expanded}
          onClick={onToggle}
          className="flex w-full items-center justify-between gap-4 p-4 text-left hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)] md:p-5"
        >
          {heading}
          <span
            aria-hidden
            className="hidden h-9 shrink-0 items-center rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)] md:inline-flex"
          >
            {actionLabel}
          </span>
          <svg
            aria-hidden
            viewBox="0 0 24 24"
            className={cn(
              'size-5 shrink-0 text-[var(--text-muted)] transition-transform md:hidden',
              expanded && 'rotate-90',
            )}
            fill="none" stroke="currentColor" strokeWidth="1.75"
            strokeLinecap="round" strokeLinejoin="round"
          >
            <path d="m9 6 6 6-6 6" />
          </svg>
        </button>
      ) : (
        <div className="flex items-center justify-between gap-4 p-4 md:p-5">
          {heading}
        </div>
      )}
      {expanded && children ? (
        <div className="px-4 pb-4 md:px-5 md:pb-5">{children}</div>
      ) : null}
    </div>
  );
}
