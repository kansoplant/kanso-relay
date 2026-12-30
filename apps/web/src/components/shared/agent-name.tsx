import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * Agent name (main line) + job title (small subline), the one
 * shared rendering for agent lists, the conversation list,
 * the chat header and the info rail
 * (docs/visual/agent-name-title-lines.md). The subline leads
 * with the title and joins any remaining meta (handle, role,
 * department) after it; with no title the meta alone fills
 * the subline, so no surface shows a blank second line.
 * On mobile both lines wrap to two lines instead of
 * truncating mid-title (no hover tooltip on touch);
 * truncation returns at md+, where the string subline
 * keeps its full text in the native `title` tooltip.
 * Surfaces whose subline must never lose the role to
 * truncation (Settings agent card) opt into
 * `sublineTwoLines`: the subline then wraps to at most
 * two lines at every width instead of truncating at md+.
 */
const SIZES = {
  list: {
    name: 'text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] font-semibold',
    sub: 'mt-0.5 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium',
  },
  header: {
    name: 'text-[length:var(--text-headline)] leading-[var(--leading-headline)] font-semibold tracking-[-0.01em]',
    sub: 'text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium',
  },
  table: {
    name: 'text-[length:var(--text-title-sm)] leading-[var(--leading-title-sm)] font-semibold',
    sub: 'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)]',
  },
  compact: {
    name: 'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold',
    sub: 'text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium',
  },
  detail: {
    name: 'text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold',
    sub: 'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)]',
  },
} as const;

export type AgentNameSize = keyof typeof SIZES;

export function AgentNameTitle({
  name, title, meta, size = 'list', nameSuffix, className,
  sublineTwoLines = false,
}: {
  name: ReactNode;
  /** Job title; leads the subline when present. */
  title?: ReactNode;
  /** Remaining subline meta after the title (handle, role…). */
  meta?: ReactNode;
  size?: AgentNameSize;
  /** Badge rendered beside the name (e.g. header Chỉ xem). */
  nameSuffix?: ReactNode;
  className?: string;
  /** Subline wraps to ≤2 lines at every width (default off:
   *  two lines on mobile, one truncated line from md up). */
  sublineTwoLines?: boolean;
}) {
  const sub = title && meta ? <>{title} · {meta}</> : title ?? meta;
  const subText = typeof title === 'string' && typeof meta === 'string'
    ? `${title} · ${meta}`
    : typeof sub === 'string' ? sub : undefined;
  const wrapCls = 'line-clamp-2 [overflow-wrap:anywhere] '
    + 'md:line-clamp-1 md:truncate';
  const subWrapCls = sublineTwoLines
    ? 'line-clamp-2 [overflow-wrap:anywhere]' : wrapCls;
  const nameCls = cn(
    'min-w-0 text-[var(--text-primary)]', SIZES[size].name, wrapCls,
  );
  return (
    <span data-agent-name-title className={cn('block min-w-0', className)}>
      <span className="flex min-w-0 items-center gap-2">
        {size === 'header' || size === 'detail'
          ? <h2 className={nameCls}>{name}</h2>
          : <strong className={nameCls}>{name}</strong>}
        {nameSuffix}
      </span>
      {sub ? (
        <span data-agent-title-line title={subText}
          className={cn(
            'block text-[var(--text-secondary)]', subWrapCls,
            SIZES[size].sub,
          )}>
          {sub}
        </span>
      ) : null}
    </span>
  );
}
