import { cva, type VariantProps } from 'class-variance-authority';
import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

const alertVariants = cva('rounded-[var(--radius-md)] border px-4 py-3 text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)]', {
  defaultVariants: { variant: 'default' },
  variants: {
    variant: {
      default: 'border-border bg-muted/50 text-foreground',
      destructive: 'border-destructive/30 bg-destructive-bg text-destructive',
      warning: 'border-warning/30 bg-warning-bg text-warning',
    },
  },
});

export interface AlertProps extends HTMLAttributes<HTMLDivElement>, VariantProps<typeof alertVariants> {}

export function Alert({ className, variant, ...props }: AlertProps) {
  return <div role="alert" className={cn(alertVariants({ variant }), className)} {...props} />;
}

export function AlertTitle({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return <h3 className={cn('font-medium leading-none', className)} {...props} />;
}

export function AlertDescription({ className, ...props }: HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn('mt-1 [&_p]:leading-relaxed', className)} {...props} />;
}
