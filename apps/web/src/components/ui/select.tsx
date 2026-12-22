import * as React from 'react';
import { cn } from '@/lib/utils';
import { inputClassName } from './input';

export interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  /**
   * Disabled empty-value option shown until a real value is chosen.
   * Screens that allow clearing back to "all"/"none" pass that as an
   * explicit selectable <option> child instead; the placeholder itself
   * is never a submittable value, so `required` validation still fires.
   */
  placeholder?: string;
  /** Options are loading: the control is disabled and marked aria-busy. */
  loading?: boolean;
}

/**
 * Native <select> with shared tokens. All native attributes and the
 * ref pass through unchanged (name/id/required/disabled/value/
 * defaultValue/onChange(event), <optgroup>, disabled options), so
 * migrating a raw <select> never changes the submitted payload.
 */
const Select = React.forwardRef<HTMLSelectElement, SelectProps>(
  (
    {
      className,
      placeholder,
      loading = false,
      disabled,
      multiple,
      value,
      defaultValue,
      children,
      ...props
    },
    ref,
  ) => {
    const showPlaceholder = placeholder !== undefined && !multiple;
    // A disabled placeholder option is skipped as the implicit default,
    // so an uncontrolled select would silently start on the first enabled
    // option. Pin the uncontrolled default to the placeholder's empty
    // value (form reset returns there too); an explicit value/defaultValue
    // from the screen always wins.
    const resolvedDefaultValue =
      value === undefined ? (defaultValue ?? (showPlaceholder ? '' : undefined)) : undefined;
    return (
      <span className="relative block w-full min-w-0">
        <select
          ref={ref}
          disabled={disabled || loading}
          multiple={multiple}
          value={value}
          defaultValue={resolvedDefaultValue}
          aria-busy={loading || undefined}
          className={cn(
            inputClassName,
            'appearance-none pr-[calc(var(--touch-target-min)+var(--space-1))]',
            'aria-[invalid=true]:border-[var(--status-error)]',
            className,
          )}
          {...props}
        >
          {showPlaceholder && (
            <option value="" disabled hidden>
              {placeholder}
            </option>
          )}
          {children}
        </select>
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          className="pointer-events-none absolute top-1/2 right-[var(--space-3)] size-[var(--icon-sm)] -translate-y-1/2 text-[var(--icon-color)]"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </span>
    );
  },
);
Select.displayName = 'Select';

export { Select };
