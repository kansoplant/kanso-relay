import {
  useEffect, useId, useRef, useState, type ReactNode,
} from 'react';
import { cn } from '@/lib/utils';

export interface TooltipProps {
  /** Accessible name of the trigger, e.g. what the note is about. */
  label: string;
  /** Note shown on hover, focus or tap; never the only copy of
   *  information the user must act on. */
  content: ReactNode;
  className?: string;
  /** Popup edge aligned to the trigger; `end` for triggers
   *  near the right edge so the note stays on screen. */
  align?: 'start' | 'end';
  /**
   * Render this text as the trigger instead of the note icon
   * (e.g. a short status label beside a message time); the
   * explanation still opens on hover, focus or tap.
   */
  triggerText?: string;
  triggerClassName?: string;
  /** Popup width override for triggers offset from the edge. */
  contentClassName?: string;
}

/**
 * Shared note tooltip (Owner 2026-12-25): secondary notes (a
 * grant reason beside a thread, …) stay out of the row until
 * asked for, instead of widening/cramping the column. Opens on
 * hover and keyboard focus, toggles on tap/click/Enter, and
 * closes on outside press or Escape — Escape closes only the
 * topmost layer: the tooltip when it is on top, otherwise
 * the confirm/step-up dialog opened over it. The trigger is a real
 * button, so the note is reachable without a pointer;
 * `aria-describedby` links it while open.
 *
 * Activation toggles the state visible when the gesture
 * started, not the state its own focus/hover side effects
 * created: a tap on a closed tooltip focuses (opening it) and
 * then clicks, and must end open; Enter or a click on a
 * tooltip already open from focus/hover must end closed, and
 * stays closed until focus/hover leaves and returns.
 */
export function Tooltip({
  label, content, className, align = 'start', triggerText, triggerClassName,
  contentClassName,
}: TooltipProps) {
  const [open, setOpen] = useState(false);
  const tooltipId = useId();
  const rootRef = useRef<HTMLSpanElement>(null);
  // Open state when the current activation gesture began;
  // null when the click arrives without a gesture we saw.
  const gestureOpenRef = useRef<boolean | null>(null);
  // Hover synthesized after a tap (or already present during
  // a click) must not reopen a tooltip activation just
  // closed; it re-arms when the pointer leaves.
  const hoverSuppressedRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // Layering: a confirm/step-up dialog opened over this
        // tooltip is the topmost layer and owns Escape. Only
        // claim it when no modal is open, or this tooltip sits
        // inside the topmost modal panel (document order is
        // stacking order, as in AccessibleDialog).
        const panels = document.querySelectorAll(
          '[role="dialog"][aria-modal="true"]');
        const topPanel = panels[panels.length - 1];
        if (topPanel && !topPanel.contains(rootRef.current)) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  return (
    <span
      ref={rootRef}
      className={cn('relative inline-flex shrink-0', className)}
      onMouseEnter={() => {
        if (!hoverSuppressedRef.current) setOpen(true);
      }}
      onMouseLeave={() => {
        hoverSuppressedRef.current = false;
        setOpen(false);
      }}
    >
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-describedby={open ? tooltipId : undefined}
        onPointerDown={() => {
          gestureOpenRef.current = open;
          hoverSuppressedRef.current = true;
        }}
        onClick={() => {
          const gestureOpen = gestureOpenRef.current;
          gestureOpenRef.current = null;
          setOpen(gestureOpen === null
            ? (value) => !value
            : !gestureOpen);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            gestureOpenRef.current = open;
          }
        }}
        className={triggerText
          ? cn('coarse-touch-target inline-flex min-h-11 min-w-11 items-center justify-center rounded-[var(--radius-xs)] px-1 underline md:min-h-0 md:min-w-0 md:px-0 decoration-dotted underline-offset-2 hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]', triggerClassName)
          : 'grid size-9 place-items-center rounded-[var(--radius-sm)] text-[var(--icon-color)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]'}
      >
        {triggerText ?? (
          <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)]" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 4h14v12H9l-4 4z" />
            <path d="M9 9h6M9 12h4" />
          </svg>
        )}
      </button>
      {open && (
        <span
          role="tooltip"
          id={tooltipId}
          className={cn(
            'absolute top-full z-[var(--z-popover)] mt-[var(--space-1)] w-max max-w-[min(280px,80vw)]',
            align === 'end' ? 'right-0' : 'left-0',
            'rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-3)] py-[var(--space-2)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] break-words whitespace-normal text-[var(--text-primary)] shadow-[var(--shadow-lg)]',
            contentClassName,
          )}
        >
          {content}
        </span>
      )}
    </span>
  );
}
