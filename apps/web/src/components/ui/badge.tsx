import { cva, type VariantProps } from 'class-variance-authority';
import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

/**
 * Status badge. Colour is never the only signal: every badge carries a
 * text label, so status stays readable without colour.
 */
const badgeVariants = cva(
  'inline-flex items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-xs)] px-2 py-0.5 text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-medium',
  {
    defaultVariants: { variant: 'neutral' },
    variants: {
      variant: {
        neutral: 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
        success: 'bg-success-bg text-success',
        warning: 'bg-warning-bg text-warning',
        destructive: 'bg-destructive-bg text-destructive',
        primary: 'bg-[var(--primary-100)] text-[var(--primary-900)]',
      },
    },
  },
);

export interface BadgeProps
  extends HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {
  /** Optional filled dot before the label (decorative). */
  dot?: boolean;
}

export function Badge({ className, variant, dot = false, children, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props}>
      {dot && <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}
