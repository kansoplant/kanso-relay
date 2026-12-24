import * as React from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * Shared input contract (S0 export): radius 8, subtle background,
 * body-sm 13/18, px12; height 44 on mobile, 40 from md, and >=44
 * on coarse pointers at any width. Focus moves to surface with a
 * 2px ring. Disabled keeps >=4.5:1 text (no opacity dimming).
 */
export const inputClassName =
  'coarse-touch-target min-h-[var(--touch-target-min)] md:min-h-[var(--control-height-input)] w-full min-w-0 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-[var(--space-3)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] font-normal text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)] focus:border-[var(--border-focus)] focus:bg-[var(--bg-surface)] focus:ring-2 focus:ring-[var(--border-focus)] disabled:cursor-not-allowed disabled:bg-[var(--state-disabled-bg)] disabled:text-[var(--state-disabled-text)]';

export type InputProps = React.InputHTMLAttributes<HTMLInputElement>;

/** Shared text input (global design tokens). Use for every form field. */
const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type = 'text', ...props }, ref) => (
    <input ref={ref} type={type} className={cn(inputClassName, className)} {...props} />
  ),
);
Input.displayName = 'Input';

/** Shared radio input; pair with a wrapping <label> card. */
const Radio = React.forwardRef<HTMLInputElement, Omit<InputProps, 'type'>>(
  ({ className, ...props }, ref) => (
    <input
      ref={ref}
      type="radio"
      className={cn('mt-1 shrink-0 accent-[var(--action-primary)]', className)}
      {...props}
    />
  ),
);
Radio.displayName = 'Radio';

export interface PasswordInputProps extends Omit<InputProps, 'type'> {
  /** Accessible labels for the show/hide toggle. */
  showLabel?: string;
  hideLabel?: string;
}

/**
 * Password field with the show/hide eye inside the field, right-aligned,
 * so the field keeps the same full width as the fields around it.
 */
const PasswordInput = React.forwardRef<HTMLInputElement, PasswordInputProps>(
  ({ className, showLabel = 'Hiện mật khẩu', hideLabel = 'Ẩn mật khẩu', disabled, ...props }, ref) => {
    const [visible, setVisible] = React.useState(false);
    return (
      <span className="relative block w-full min-w-0">
        <Input
          ref={ref}
          type={visible ? 'text' : 'password'}
          className={cn('pr-[calc(var(--touch-target-min)+var(--space-1))]', className)}
          disabled={disabled}
          {...props}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled}
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? hideLabel : showLabel}
          aria-pressed={visible}
          className="absolute top-1/2 right-[var(--space-1)] size-[var(--touch-target-min)] -translate-y-1/2 text-[var(--icon-color)]"
        >
          <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]" fill="none" stroke="currentColor" strokeWidth="1.75">
            <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z" />
            <circle cx="12" cy="12" r="3" />
            {visible ? <path d="M4 4l16 16" /> : null}
          </svg>
        </Button>
      </span>
    );
  },
);
PasswordInput.displayName = 'PasswordInput';

export interface CheckboxProps extends Omit<InputProps, 'type'> {
  /**
   * Mixed state (e.g. select-all over only the visible rows / current
   * page, as declared by the screen). Sets the DOM `indeterminate`
   * property, which has no HTML attribute, and exposes
   * `aria-checked="mixed"` unless the caller overrides `aria-checked`.
   * The `onChange(event)` contract is unchanged.
   */
  indeterminate?: boolean;
}

/** Shared checkbox input; pair with a wrapping <label> row. */
const Checkbox = React.forwardRef<HTMLInputElement, CheckboxProps>(
  ({ className, indeterminate = false, 'aria-checked': ariaChecked, ...props }, ref) => {
    const setRef = React.useCallback(
      (node: HTMLInputElement | null) => {
        if (node) node.indeterminate = indeterminate;
        if (typeof ref === 'function') ref(node);
        else if (ref) ref.current = node;
      },
      [ref, indeterminate],
    );
    return (
      <input
        ref={setRef}
        type="checkbox"
        aria-checked={ariaChecked ?? (indeterminate ? 'mixed' : undefined)}
        className={cn('size-[var(--icon-md)] shrink-0 accent-[var(--action-primary)]', className)}
        {...props}
      />
    );
  },
);
Checkbox.displayName = 'Checkbox';

export { Checkbox, Input, PasswordInput, Radio };
