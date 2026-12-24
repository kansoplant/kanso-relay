import { cn } from '@/lib/utils';

/**
 * Tabs without a Radix dependency. `@radix-ui/react-tabs` is not
 * installed in this workspace; if a later M4 worker adds it, this
 * component can be swapped for the Radix version without changing the
 * `value`/`onValueChange`/`items` API used by pages.
 */
export interface TabItem {
  value: string;
  label: string;
  /** Optional count shown next to the label. */
  count?: number;
}

export interface TabsProps {
  items: TabItem[];
  value: string;
  onValueChange: (value: string) => void;
  /** Accessible label for the tab list. */
  ariaLabel?: string;
}

export function Tabs({ items, value, onValueChange, ariaLabel }: TabsProps) {
  return (
    <div role="tablist" aria-label={ariaLabel} className="flex gap-1 border-b border-border">
      {items.map((item) => {
        const selected = item.value === value;
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onValueChange(item.value)}
            className={cn(
              'coarse-touch-target -mb-px border-b-2 px-3 pb-2 pt-1 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
              selected
                ? 'border-primary text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {item.label}
            {item.count !== undefined && (
              <span className="tnum ml-1.5 rounded-[var(--radius-xs)] bg-muted px-2 py-0.5 text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] text-muted-foreground">
                {item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Small inline spinner (button / inline loading state). */
export function Spinner({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn('inline-block size-4 animate-spin rounded-full border-2 border-current border-t-transparent', className)}
    />
  );
}
