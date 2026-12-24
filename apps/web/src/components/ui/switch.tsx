import * as React from 'react';
import { cn } from '@/lib/utils';

export interface SwitchProps
  extends Omit<
    React.ButtonHTMLAttributes<HTMLButtonElement>,
    'type' | 'onChange' | 'value' | 'aria-checked' | 'role'
  > {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}

/**
 * On/off switch as a native <button role="switch">: Space/Enter fire
 * the click natively (no key handler, so no double toggle), a wrapping
 * or htmlFor <label> still activates it, and `disabled` suppresses
 * every event. Give it an accessible name via children (visible label),
 * aria-label, or aria-labelledby. It is not a form field — the screen
 * owns the state, and confirms sensitive actions itself (ConfirmDialog)
 * before calling onCheckedChange's effect.
 */
const Switch = React.forwardRef<HTMLButtonElement, SwitchProps>(
  ({ checked, onCheckedChange, disabled, className, children, onClick, ...props }, ref) => (
    <button
      ref={ref}
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) onCheckedChange(!checked);
      }}
      className={cn(
        'inline-flex min-h-[var(--touch-target-min)] items-center gap-[var(--space-3)] rounded-[var(--radius-md)] text-left',
        'focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
        'disabled:cursor-not-allowed disabled:text-[var(--state-disabled-text)]',
        className,
      )}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn(
          'relative h-[var(--space-6)] w-[var(--space-10)] shrink-0 rounded-[var(--radius-pill)]',
          'transition-colors duration-[var(--motion-fast)]',
          disabled
            ? 'bg-[var(--state-disabled-bg)]'
            : checked ? 'bg-[var(--action-primary)]' : 'bg-[var(--border-strong)]',
        )}
      >
        <span
          className={cn(
            'absolute top-1/2 left-[var(--space-1)] size-[var(--icon-md)] -translate-y-1/2 rounded-[var(--radius-circle)] bg-[var(--bg-surface)] shadow-[var(--shadow-sm)]',
            'transition-transform duration-[var(--motion-fast)]',
            checked && 'translate-x-[calc(var(--space-4)-var(--space-1))]',
          )}
        />
      </span>
      {children}
    </button>
  ),
);
Switch.displayName = 'Switch';

export { Switch };
