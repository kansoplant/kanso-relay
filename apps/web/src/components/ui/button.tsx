import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

/**
 * Shared button contract (S0, Settings/Profile export): radius 8,
 * label-md 12/16/500, height 36 (small 32, label-sm 12/14), no
 * shadow, secondary on subtle with the default border, 2px focus
 * ring, >=44px target on coarse pointers. Disabled uses bg/text
 * tokens (>=4.5:1), never opacity-dimmed text. Destructive text
 * actions use `destructive-outline`, not bare ghost text.
 */
const buttonVariants = cva(
  'coarse-touch-target inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[var(--radius-sm)] text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] disabled:pointer-events-none disabled:bg-[var(--state-disabled-bg)] disabled:text-[var(--state-disabled-text)] [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0',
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
        sm: 'h-8 px-2 py-1 text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)]',
      },
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary-hover',
        destructive: 'bg-destructive text-primary-foreground hover:bg-destructive/90',
        'destructive-outline':
          'border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--status-error)] hover:bg-[var(--status-error-bg)]',
        ghost: 'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
        link: 'text-[var(--action-primary)] underline-offset-4 hover:underline disabled:bg-transparent',
        outline:
          'border border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
        secondary:
          'border border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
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
