import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

/**
 * Shared button contract (S0, Settings/Profile export): pill on mobile / radius 8 from md,
 * label-md 12/16/500, height 36 (small 32, label-sm 12/14),
 * subtle mobile shadow on filled/outline variants only (never
 * ghost/link, none from md), secondary on subtle with the default border, 2px focus
 * ring, >=44px target on coarse pointers. Disabled uses bg/text
 * tokens (>=4.5:1), never opacity-dimmed text. Destructive text
 * actions use `destructive-outline`, not bare ghost text.
 */
const buttonVariants = cva(
  'coarse-touch-target inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--radius-pill)] active:scale-[0.98] md:gap-2 md:rounded-[var(--radius-sm)] md:active:scale-100 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium transition-[color,background-color,transform] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] disabled:pointer-events-none disabled:bg-[var(--state-disabled-bg)] disabled:text-[var(--state-disabled-text)] [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0',
  {
    defaultVariants: {
      size: 'default',
      variant: 'default',
    },
    variants: {
      size: {
        default: 'h-9 px-4 py-2',
        icon: 'h-9 w-9',
        lg: 'h-10 px-4 py-2',
        sm: 'h-8 px-3 py-1 md:px-2 text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)]',
      },
      variant: {
        default: 'bg-primary text-primary-foreground shadow-[var(--shadow-sm)] hover:bg-primary-hover md:shadow-none',
        destructive: 'bg-destructive text-primary-foreground shadow-[var(--shadow-sm)] hover:bg-destructive/90 md:shadow-none',
        'destructive-outline':
          'border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--status-error)] shadow-[var(--shadow-sm)] hover:bg-[var(--status-error-bg)] md:shadow-none',
        ghost: 'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
        link: 'text-[var(--action-primary)] underline-offset-4 hover:underline disabled:bg-transparent',
        outline:
          'border border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--text-primary)] shadow-[var(--shadow-sm)] hover:bg-[var(--bg-hover)] md:shadow-none',
        secondary:
          'border border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--text-primary)] shadow-[var(--shadow-sm)] hover:bg-[var(--bg-hover)] md:shadow-none',
      },
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ asChild = false, className, size, variant, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp
        className={cn(buttonVariants({ className, size, variant }))}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = 'Button';

export { Button, buttonVariants };
