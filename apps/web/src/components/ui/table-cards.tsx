import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';
import type { TableAlign } from './table';

const alignClassName: Record<TableAlign, string> = {
  center: 'text-center',
  left: 'text-left',
  right: 'text-right',
};

/**
 * Mobile cards — opt-in only. A screen that wants cards on small screens
 * renders <TableCards> instead of (never in addition to, in the same
 * accessibility tree) the table, choosing its own breakpoint. Rendering
 * both would duplicate every interactive element for assistive tech.
 */
export function TableCards({ className, ...props }: HTMLAttributes<HTMLUListElement>) {
  return <ul className={cn('grid gap-[var(--space-3)]', className)} {...props} />;
}

export function TableCard({ className, ...props }: HTMLAttributes<HTMLLIElement>) {
  return (
    <li
      className={cn(
        'rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)] shadow-[var(--shadow-xs)]',
        className,
      )}
      {...props}
    />
  );
}

export interface TableCardFieldProps {
  label: React.ReactNode;
  align?: TableAlign;
  children: React.ReactNode;
  className?: string;
}

/** One label/value pair inside a card; use inside a <dl> in the card. */
export function TableCardField({ label, align = 'left', children, className }: TableCardFieldProps) {
  return (
    <div className={cn('flex items-baseline justify-between gap-[var(--space-3)] py-[var(--space-1)]', className)}>
      <dt className="shrink-0 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
        {label}
      </dt>
      <dd className={cn('min-w-0 text-sm text-[var(--text-primary)]', alignClassName[align])}>{children}</dd>
    </div>
  );
}
