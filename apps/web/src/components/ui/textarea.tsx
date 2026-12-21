import * as React from 'react';
import { cn } from '@/lib/utils';
import { inputClassName } from './input';

export type TextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement>;

function textLength(value: TextareaProps['value'] | TextareaProps['defaultValue']): number {
  return value === undefined || value === null ? 0 : String(value).length;
}

/**
 * Native <textarea> with shared tokens: all attributes and the ref
 * pass through, resize is vertical only, and a character count renders
 * only when a real `maxLength` is set (never a decorative limit).
 * The count is aria-hidden; `maxLength` itself is enforced natively.
 */
const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(
  ({ className, rows = 4, maxLength, value, defaultValue, onChange, ...props }, ref) => {
    const [uncontrolledLength, setUncontrolledLength] = React.useState(() =>
      textLength(defaultValue),
    );
    const length = value !== undefined ? textLength(value) : uncontrolledLength;
    const innerRef = React.useRef<HTMLTextAreaElement | null>(null);
    const setRef = React.useCallback(
      (node: HTMLTextAreaElement | null) => {
        innerRef.current = node;
        if (typeof ref === 'function') ref(node);
        else if (ref) ref.current = node;
      },
      [ref],
    );
    React.useEffect(() => {
      const form = innerRef.current?.form;
      if (!form || value !== undefined) return;
      const onReset = () => {
        queueMicrotask(() => setUncontrolledLength(textLength(defaultValue)));
      };
      form.addEventListener('reset', onReset);
      return () => form.removeEventListener('reset', onReset);
    }, [defaultValue, value]);
    return (
      <span className="flex w-full min-w-0 flex-col gap-[var(--space-1)]">
        <textarea
          ref={setRef}
          rows={rows}
          maxLength={maxLength}
          value={value}
          defaultValue={defaultValue}
          onChange={(event) => {
            setUncontrolledLength(event.target.value.length);
            onChange?.(event);
          }}
          className={cn(
            inputClassName,
            'resize-y py-[var(--space-2)]',
            'aria-[invalid=true]:border-[var(--status-error)]',
            className,
          )}
          {...props}
        />
        {maxLength !== undefined && (
          <span
            aria-hidden="true"
            className="self-end text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]"
          >
            {length}/{maxLength}
          </span>
        )}
      </span>
    );
  },
);
Textarea.displayName = 'Textarea';

export { Textarea };
