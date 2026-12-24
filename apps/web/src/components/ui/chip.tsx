import * as React from 'react';
import { cn } from '@/lib/utils';

const chipClassName =
  'inline-flex min-h-[var(--touch-target-min)] items-center gap-[var(--space-1)] rounded-[var(--radius-pill)] border px-[var(--space-3)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium transition-colors duration-[var(--motion-fast)]';

export interface ToggleChipProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'aria-pressed'> {
  pressed: boolean;
  onPressedChange: (pressed: boolean) => void;
}

/**
 * Toggle chip: one <button aria-pressed>. For a non-interactive label
 * use Badge instead; for a removable selection use RemovableChip.
 */
const ToggleChip = React.forwardRef<HTMLButtonElement, ToggleChipProps>(
  ({ pressed, onPressedChange, disabled, className, onClick, children, ...props }, ref) => (
    <button
      ref={ref}
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) onPressedChange(!pressed);
      }}
      className={cn(
        chipClassName,
        'focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
        'disabled:cursor-not-allowed disabled:bg-[var(--state-disabled-bg)] disabled:text-[var(--state-disabled-text)]',
        pressed
          ? 'border-transparent bg-[var(--bg-selected)] text-[var(--primary-900)]'
          : 'border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
        className,
      )}
      {...props}
    >
      {children}
    </button>
  ),
);
ToggleChip.displayName = 'ToggleChip';

export interface RemovableChipProps {
  children: React.ReactNode;
  /** Accessible name of the remove button, e.g. "Bỏ chọn <tên>". */
  removeLabel: string;
  onRemove: () => void;
  disabled?: boolean;
  className?: string;
}

/**
 * Removable chip: the label is plain text and only the × is a button,
 * so there are never nested buttons and the remove target is explicit.
 */
function RemovableChip({ children, removeLabel, onRemove, disabled, className }: RemovableChipProps) {
  return (
    <span
      className={cn(
        chipClassName,
        'border-transparent bg-[var(--bg-selected)] pr-[var(--space-1)] text-[var(--primary-900)]',
        disabled && 'bg-[var(--state-disabled-bg)] text-[var(--state-disabled-text)]',
        className,
      )}
    >
      <span className="min-w-0 truncate">{children}</span>
      <button
        type="button"
        aria-label={removeLabel}
        disabled={disabled}
        onClick={onRemove}
        className={cn(
          'grid size-[var(--touch-target-min)] shrink-0 place-items-center rounded-[var(--radius-circle)]',
          'hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
          'disabled:cursor-not-allowed',
        )}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          className="size-[var(--icon-sm)]"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
        >
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </span>
  );
}

export { RemovableChip, ToggleChip };
