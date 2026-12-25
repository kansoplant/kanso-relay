import { useId, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface TooltipProps {
  /** Accessible name of the trigger, e.g. what the note is about. */
  label: string;
  /** Note shown on hover, focus or tap; never the only copy of
   *  information the user must act on. */
  content: ReactNode;
  className?: string;
}

/**
 * Shared note tooltip (Owner 2026-12-25): secondary notes (a
 * grant reason beside a thread, …) stay out of the row until
 * asked for, instead of widening/cramping the column. Opens on
 * hover and keyboard focus, toggles on tap/click for touch, and
 * Escape closes only the tooltip — never the dialog under it.
 * The trigger is a real button, so the note is reachable
 * without a pointer; `aria-describedby` links it while open.
 */
export function Tooltip({ label, content, className }: TooltipProps) {
  const [open, setOpen] = useState(false);
  const tooltipId = useId();
  return (
    <span
      className={cn('relative inline-flex shrink-0', className)}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? tooltipId : undefined}
        onClick={() => setOpen((value) => !value)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
          }
        }}
        className="grid size-9 place-items-center rounded-[var(--radius-sm)] text-[var(--icon-color)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]"
      >
        <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)]" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 4h14v12H9l-4 4z" />
          <path d="M9 9h6M9 12h4" />
        </svg>
      </button>
      {open && (
        <span
          role="tooltip"
          id={tooltipId}
          className="absolute top-full left-0 z-[var(--z-popover)] mt-[var(--space-1)] w-max max-w-[min(280px,80vw)] rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-3)] py-[var(--space-2)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] break-words whitespace-normal text-[var(--text-primary)] shadow-[var(--shadow-lg)]"
        >
          {content}
        </span>
      )}
    </span>
  );
}
