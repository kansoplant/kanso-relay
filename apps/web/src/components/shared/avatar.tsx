import type { PresenceStatus } from '@kanso-relay/shared';
import { cn } from '@/lib/utils';

/** Aligned with shared PresenceStatus (Slice 0 contract). */
export type Presence = PresenceStatus;
const tones = {
  sage: 'bg-[var(--avatar-sage)]',
  blue: 'bg-[var(--avatar-blue)]',
  sand: 'bg-[var(--avatar-sand)]',
  lavender: 'bg-[var(--avatar-lavender)]',
  neutral: 'bg-[var(--avatar-neutral)]',
} as const;
export type AvatarTone = keyof typeof tones;
const sizes = {
  xs: 'size-6 text-[length:var(--text-badge)] leading-[var(--leading-badge)]',
  sm: 'size-8 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium',
  md: 'size-10 text-[length:var(--text-footnote)] leading-[var(--leading-footnote)]',
  lg: 'size-12 text-[length:var(--text-callout)] leading-[var(--leading-callout)]',
} as const;

export function initials(name: string): string {
  return name.trim().split(/\s+/).filter((p) => /\p{L}/u.test(p[0] ?? '')).slice(0, 2).map((p) => p[0]?.toUpperCase() ?? '').join('') || '?';
}

export function Avatar({ name, tone = 'sage', size = 'md', presence, className }: {
  name: string; tone?: AvatarTone; size?: keyof typeof sizes; presence?: Presence; className?: string;
}) {
  return (
    <span data-avatar-size={size} className={cn('relative inline-grid shrink-0 place-items-center rounded-full font-semibold text-[var(--primary-900)]', tones[tone], sizes[size], className)} aria-label={name} role="img">
      {initials(name)}
      {presence ? <span aria-label={`presence ${presence}`} className={cn('absolute right-0 bottom-0 size-2.5 rounded-full ring-2 ring-[var(--bg-surface)]', presence === 'active' ? 'bg-[var(--status-success)]' : presence === 'processing' ? 'bg-[var(--status-warning)]' : 'bg-[var(--status-offline)]')} /> : null}
    </span>
  );
}

/** Group avatar: stacked member avatars + member-count badge (never a single initial). */
export function GroupAvatar({ members, memberCount, size = 'md', hideCount = false, stacked = 3 }: {
  members: string[]; memberCount: number; size?: keyof typeof sizes;
  /** Conversation surface stacks 2 (export); elsewhere 3. */
  stacked?: number;
  /** Direct pair in header/rail identity: stacked, no count badge. */
  hideCount?: boolean;
}) {
  const shown = members.slice(0, stacked);
  return (
    <span className="relative inline-flex shrink-0" role="img" aria-label={`Group of ${memberCount} members`}>
      {shown.map((m, i) => (
        <Avatar key={`${m}-${i}`} name={m} size={size} tone={(['sage', 'blue', 'sand'] as const)[i]} className={cn('ring-2 ring-[var(--bg-surface)]', i > 0 && '-ml-3')} />
      ))}
      {!hideCount && <span className="absolute -right-1.5 -bottom-1 grid h-5 min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium text-[var(--text-inverse)] ring-2 ring-[var(--bg-surface)]">{memberCount}</span>}
    </span>
  );
}
