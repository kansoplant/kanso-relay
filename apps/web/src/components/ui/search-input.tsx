import * as React from 'react';
import { cn } from '@/lib/utils';
import { inputClassName, type InputProps } from './input';

export interface SearchInputProps
  extends Omit<InputProps, 'type' | 'value' | 'defaultValue' | 'onChange' | 'aria-label' | 'aria-labelledby'> {
  /** Accessible label; rendered visibly unless `hideLabel`. */
  label: string;
  hideLabel?: boolean;
  value: string;
  /** Typing and clearing both report here; debounce/API stay with the screen. */
  onValueChange: (value: string) => void;
  clearLabel?: string;
  /**
   * Optional action anchored inside the field's trailing edge
   * (e.g. a scope-explanation tooltip), so the field can span
   * its full column width instead of reserving space beside
   * it. The action keeps a 36px (size-9) footprint; when the
   * clear button appears it sits to the action's left, and
   * the input's right padding grows to keep typed text clear
   * of both.
   */
  trailingAction?: React.ReactNode;
}

/**
 * Controlled search field: type="search", a clear button (type="button",
 * so it never submits), and Escape clears. Escape/clear never fire
 * mid-IME-composition, and Enter keeps its native form behaviour.
 * Clearing returns focus to the input.
 */
const SearchInput = React.forwardRef<HTMLInputElement, SearchInputProps>(
  (
    {
      label,
      hideLabel = false,
      value,
      onValueChange,
      clearLabel = 'Xoá tìm kiếm',
      trailingAction,
      id,
      className,
      disabled,
      readOnly,
      onKeyDown,
      onCompositionStart,
      onCompositionEnd,
      ...props
    },
    ref,
  ) => {
    const generatedId = React.useId().replace(/:/g, '');
    const inputId = id ?? `search-${generatedId}`;
    const innerRef = React.useRef<HTMLInputElement | null>(null);
    const composingRef = React.useRef(false);
    const setRef = React.useCallback(
      (node: HTMLInputElement | null) => {
        innerRef.current = node;
        if (typeof ref === 'function') ref(node);
        else if (ref) ref.current = node;
      },
      [ref],
    );
    const clear = () => {
      onValueChange('');
      innerRef.current?.focus();
    };
    const showClear = value.length > 0 && !disabled && !readOnly;
    return (
      <span className="flex w-full min-w-0 flex-col gap-[var(--space-1)]">
        <label
          htmlFor={inputId}
          className={cn(
            'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]',
            hideLabel && 'sr-only',
          )}
        >
          {label}
        </label>
        <span className="relative block w-full min-w-0">
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="pointer-events-none absolute top-1/2 left-[var(--space-3)] size-4 -translate-y-1/2 text-[var(--icon-color)]"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <input
            ref={setRef}
            id={inputId}
            type="search"
            value={value}
            disabled={disabled}
            readOnly={readOnly}
            onChange={(event) => onValueChange(event.target.value)}
            onCompositionStart={(event) => {
              composingRef.current = true;
              onCompositionStart?.(event);
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              onCompositionEnd?.(event);
            }}
            onKeyDown={(event) => {
              onKeyDown?.(event);
              if (event.defaultPrevented || event.key !== 'Escape') return;
              if (
                composingRef.current ||
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229
              ) {
                // Mid-composition Escape is the IME's (cancel composition):
                // do not clear, and do not let it bubble to a parent dialog
                // that would close on the same keypress. No preventDefault:
                // the IME still needs the key.
                event.stopPropagation();
                return;
              }
              if (value.length === 0 || disabled || readOnly) return;
              event.preventDefault();
              event.stopPropagation();
              clear();
            }}
            className={cn(
              inputClassName,
              // S0: shared default is the export input form
              // (subtle, radius 8) on every surface.
              'placeholder:text-[var(--text-secondary)]',
              'pl-[calc(var(--space-3)+var(--icon-sm)+var(--space-2))]',
              trailingAction
                ? showClear
                  ? 'pr-[calc(var(--touch-target-min)+2.25rem+var(--space-3))]'
                  : 'pr-[calc(2.25rem+var(--space-2))]'
                : showClear
                  && 'pr-[calc(var(--touch-target-min)+var(--space-1))]',
              '[&::-webkit-search-cancel-button]:hidden',
              className,
            )}
            {...props}
          />
          {showClear && (
            <button
              type="button"
              aria-label={clearLabel}
              onClick={clear}
              className={cn(
                'absolute top-1/2 grid size-[var(--touch-target-min)] -translate-y-1/2 place-items-center rounded-[var(--radius-circle)] text-[var(--icon-color)]',
                // With a trailing action anchored at the edge,
                // clear shifts left of it instead of overlapping.
                trailingAction
                  ? 'right-[calc(2.25rem+var(--space-2))]'
                  : 'right-[var(--space-1)]',
                'hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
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
          )}
          {trailingAction && (
            <span className="absolute top-1/2 right-[var(--space-1)] grid -translate-y-1/2 place-items-center">
              {trailingAction}
            </span>
          )}
        </span>
      </span>
    );
  },
);
SearchInput.displayName = 'SearchInput';

export { SearchInput };
