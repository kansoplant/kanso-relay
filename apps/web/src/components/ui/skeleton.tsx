import type { HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

/** Loading placeholder. `aria-hidden` — loading state is announced via
 *  the `role="status"` wrapper in `PageState` instead. */
export function Skeleton({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div aria-hidden="true" className={cn('animate-pulse rounded-md bg-muted', className)} {...props} />
  );
}
