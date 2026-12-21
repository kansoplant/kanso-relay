import * as React from 'react';
import { cn } from '@/lib/utils';

export interface FormFieldControlProps {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
  required?: true;
}

export interface FormFieldProps {
  label: React.ReactNode;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  required?: boolean;
  /** Explicit control id; defaults to a useId-derived one. */
  id?: string;
  className?: string;
  /**
   * Render prop: spread the argument onto the single control, e.g.
   * {(field) => <Input {...field} value={…} onChange={…} />}.
   * For a radio/checkbox group use <fieldset>/<legend> instead —
   * FormField labels exactly one control.
   */
  children: (field: FormFieldControlProps) => React.ReactNode;
}

/**
 * Label + hint + error wiring for one control. Ids come from useId
 * (colons stripped so they stay usable in selectors), hint/error are
 * linked via aria-describedby, and an error sets aria-invalid.
 */
function FormField({ label, hint, error, required, id, className, children }: FormFieldProps) {
  const generatedId = React.useId().replace(/:/g, '');
  const controlId = id ?? `field-${generatedId}`;
  const hintId = hint ? `${controlId}-hint` : undefined;
  const errorId = error ? `${controlId}-error` : undefined;
  const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined;
  return (
    <div className={cn('flex min-w-0 flex-col gap-[var(--space-1)]', className)}>
      <label
        htmlFor={controlId}
        className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]"
      >
        {label}
        {required && (
          <span aria-hidden="true" className="text-[var(--status-error)]">
            {' *'}
          </span>
        )}
      </label>
      {children({
        id: controlId,
        'aria-describedby': describedBy,
        'aria-invalid': error ? true : undefined,
        required: required ? true : undefined,
      })}
      {hint && (
        <p
          id={hintId}
          className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]"
        >
          {hint}
        </p>
      )}
      {error && (
        <p
          id={errorId}
          role="alert"
          className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--status-error)]"
        >
          {error}
        </p>
      )}
    </div>
  );
}

export { FormField };
