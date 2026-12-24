import * as React from 'react';
import type { HTMLAttributes, TdHTMLAttributes, ThHTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

/**
 * Table primitives + helpers (pre-Settings shared components, PR B).
 * Native semantics preserved (caption, th scope, aria-sort); helpers are
 * presentational — sorting/selection scope/fetching stay with the screen.
 * Mobile cards are opt-in in table-cards.tsx, never auto-converted.
 */
export function Table({ className, ...props }: HTMLAttributes<HTMLTableElement>) {
  return (
    <div className="w-full overflow-x-auto">
      <table className={cn('w-full caption-bottom text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)]', className)} {...props} />
    </div>
  );
}

export function TableCaption({ className, ...props }: HTMLAttributes<HTMLTableCaptionElement>) {
  const cls = 'mt-[var(--space-3)] text-left text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]';
  return <caption className={cn(cls, className)} {...props} />;
}

export function TableHeader({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return <thead className={cn('bg-[var(--bg-subtle)] [&_tr]:border-b', className)} {...props} />;
}

export function TableBody({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  return <tbody className={cn('[&_tr:last-child]:border-0', className)} {...props} />;
}

export function TableFooter({ className, ...props }: HTMLAttributes<HTMLTableSectionElement>) {
  const cls = 'border-t border-border bg-[var(--bg-subtle)] font-medium [&>tr]:last:border-b-0';
  return <tfoot className={cn(cls, className)} {...props} />;
}

export function TableRow({ className, ...props }: HTMLAttributes<HTMLTableRowElement>) {
  const cls = 'border-b border-border transition-colors last:border-0';
  return <tr className={cn(cls, className)} {...props} />;
}

export type TableAlign = 'left' | 'center' | 'right';

const alignClassName: Record<TableAlign, string> = { center: 'text-center', left: 'text-left', right: 'text-right' };

export interface TableHeadProps extends ThHTMLAttributes<HTMLTableCellElement> {
  align?: TableAlign;
}

export function TableHead({ className, align, scope = 'col', ...props }: TableHeadProps) {
  return (
    <th
      scope={scope}
      className={cn(
        'px-4 py-3 text-left align-middle text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-medium text-[var(--text-secondary)] [&:has([role=checkbox])]:pr-0',
        align && alignClassName[align],
        className,
      )}
      {...props}
    />
  );
}

export interface TableCellProps extends TdHTMLAttributes<HTMLTableCellElement> {
  align?: TableAlign;
}

export function TableCell({ className, align, ...props }: TableCellProps) {
  return (
    <td
      className={cn(
        'px-4 py-3 align-middle [&:has([role=checkbox])]:pr-0',
        align && alignClassName[align],
        className,
      )}
      {...props}
    />
  );
}

/** colSpan must be a positive integer; anything else collapses to 1. */
function safeColSpan(colSpan: number | undefined): number {
  return typeof colSpan === 'number' && Number.isFinite(colSpan) && colSpan >= 1
    ? Math.floor(colSpan)
    : 1;
}

export interface TableEmptyRowProps {
  /** Number of columns the message spans (the screen declares it). */
  colSpan: number;
  children?: React.ReactNode;
  className?: string;
}

/** Empty state inside <tbody>; the screen still renders the header row. */
export function TableEmptyRow({ colSpan, children = 'Không có dữ liệu', className }: TableEmptyRowProps) {
  return (
    <TableRow>
      <TableCell
        colSpan={safeColSpan(colSpan)}
        className={cn('py-[var(--space-8)] text-center text-[var(--text-muted)]', className)}
      >
        {children}
      </TableCell>
    </TableRow>
  );
}

export interface TableLoadingRowProps {
  colSpan: number;
  /** Announced once via role="status"; skeleton bars stay aria-hidden. */
  label?: string;
  className?: string;
}

/** Loading state inside <tbody>: one status announcement, no fake rows. */
export function TableLoadingRow({ colSpan, label = 'Đang tải…', className }: TableLoadingRowProps) {
  return (
    <TableRow aria-busy="true">
      <TableCell colSpan={safeColSpan(colSpan)} className={cn('py-[var(--space-6)]', className)}>
        <span role="status" className="sr-only">{label}</span>
        <span aria-hidden="true" className="grid gap-[var(--space-2)]">
          <span className="h-[var(--space-3)] w-2/3 animate-pulse rounded-[var(--radius-sm)] bg-[var(--bg-subtle)]" />
          <span className="h-[var(--space-3)] w-1/2 animate-pulse rounded-[var(--radius-sm)] bg-[var(--bg-subtle)]" />
        </span>
      </TableCell>
    </TableRow>
  );
}

export type TableSortDirection = 'asc' | 'desc' | null;

export interface SortableTableHeadProps extends Omit<TableHeadProps, 'onClick'> {
  /** Current sort for this column; null/undefined = not sorted. */
  sortDirection?: TableSortDirection;
  /** Called on activation; the screen owns the actual sorting. */
  onSort?: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}

const ariaSortValue = { asc: 'ascending', desc: 'descending' } as const;

/** Sortable header: aria-sort on <th>, type="button" (never submits). */
export function SortableTableHead({
  sortDirection = null,
  onSort,
  disabled = false,
  align,
  children,
  className,
  ...props
}: SortableTableHeadProps) {
  const indicator = sortDirection === 'asc' ? '▲' : sortDirection === 'desc' ? '▼' : '↕';
  return (
    <TableHead
      align={align}
      aria-sort={sortDirection ? ariaSortValue[sortDirection] : undefined}
      className={className}
      {...props}
    >
      {onSort ? (
        <button
          type="button"
          disabled={disabled}
          onClick={onSort}
          className={cn(
            'inline-flex min-h-[var(--touch-target-min)] items-center gap-[var(--space-1)] rounded-[var(--radius-sm)] font-medium outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] disabled:text-[var(--state-disabled-text)]',
            align === 'right' && 'flex-row-reverse',
          )}
        >
          <span>{children}</span>
          <span aria-hidden="true" className="text-[var(--text-muted)]">{indicator}</span>
        </button>
      ) : (
        children
      )}
    </TableHead>
  );
}

export interface TableSelectAllHeadProps {
  checked: boolean;
  /** Some (not all) visible rows selected. */
  indeterminate?: boolean;
  onChange: React.ChangeEventHandler<HTMLInputElement>;
  /** Accessible name stating the implemented scope (visible rows/page). */
  label?: string;
  disabled?: boolean;
  className?: string;
}

/** Select-all checkbox: indeterminate via ref effect + aria-checked="mixed". */
export function TableSelectAllHead({
  checked,
  indeterminate = false,
  onChange,
  label = 'Chọn tất cả hàng đang hiển thị',
  disabled = false,
  className,
}: TableSelectAllHeadProps) {
  const ref = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate && !checked;
  }, [indeterminate, checked]);
  return (
    <TableHead className={cn('w-[var(--touch-target-min)]', className)}>
      <input
        ref={ref}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        aria-label={label}
        aria-checked={indeterminate && !checked ? 'mixed' : checked}
        className="size-[var(--icon-md)] shrink-0 accent-[var(--action-primary)]"
      />
    </TableHead>
  );
}

export interface TableSelectCellProps {
  checked: boolean;
  onChange: React.ChangeEventHandler<HTMLInputElement>;
  /** Accessible name identifying the row, e.g. "Chọn agent muse-peter". */
  label: string;
  disabled?: boolean;
  className?: string;
}

export function TableSelectCell({ checked, onChange, label, disabled = false, className }: TableSelectCellProps) {
  return (
    <TableCell className={cn('w-[var(--touch-target-min)]', className)}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        aria-label={label}
        className="size-[var(--icon-md)] shrink-0 accent-[var(--action-primary)]"
      />
    </TableCell>
  );
}
