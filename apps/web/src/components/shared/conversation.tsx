import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Avatar, GroupAvatar } from './avatar';

export function FilterTabs<T extends string>({ tabs, value, onChange, label }: {
  tabs: readonly { value: T; label: string }[]; value: T; onChange: (v: T) => void; label: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  // Roving tabindex + arrow/Home/End keys (WAI-ARIA tabs pattern).
  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const last = tabs.length - 1;
    const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (index + last) % tabs.length
        : event.key === 'Home' ? 0
          : event.key === 'End' ? last : null;
    if (next === null) return;
    event.preventDefault();
    onChange(tabs[next].value);
    refs.current[next]?.focus();
  };
  return (
    <div role="tablist" aria-label={label} className="flex gap-4 border-b border-[var(--border-default)] px-4">
      {tabs.map((t, index) => (
        <button key={t.value} role="tab" aria-selected={value === t.value}
          tabIndex={value === t.value ? 0 : -1}
          ref={(el) => { refs.current[index] = el; }}
          onKeyDown={(event) => onKeyDown(event, index)}
          onClick={() => onChange(t.value)}
          className={cn('min-h-11 border-b-2 border-transparent text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)] [transition:var(--transition-interactive)]',
            value === t.value && 'border-[var(--action-primary)] font-semibold text-[var(--primary-900)]')}>
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function ConversationListItem({ title, preview, time, timeLabel, unread, selected, group, members, memberCount, onSelect }: {
  title: string; preview?: string; time?: string;
  /** Accessible name for the time (e.g. thread updated-at source). */
  timeLabel?: string;
  unread?: number; selected?: boolean;
  /** Shown member names for stacked avatar (max 3 rendered). */
  group?: boolean; members?: string[];
  /** Total group size, independent of how many member names are shown. */
  memberCount?: number; onSelect?: () => void;
}) {
  return (
    <button onClick={onSelect} aria-current={selected || undefined}
      className={cn('flex w-full items-center gap-3 border-b border-[var(--bg-subtle)] px-4 py-3 text-left [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)]',
        selected && 'bg-[var(--bg-selected)]')}>
      {group ? <GroupAvatar members={members ?? [title]} memberCount={memberCount ?? members?.length ?? 0} /> : <Avatar name={title} />}
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-2">
          <strong className="truncate text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">{title}</strong>
          {time ? <time aria-label={timeLabel} className="shrink-0 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] text-[var(--text-muted)]">{time}</time> : null}
        </span>
        {preview ? <span className="mt-0.5 block truncate text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">{preview}</span> : null}
      </span>
      {unread ? <span aria-label={`${unread} unread`} className="grid min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-semibold text-[var(--text-inverse)]">{unread}</span> : null}
    </button>
  );
}

export type BubbleSide = 'left' | 'right' | 'group';
/** Messages: human right. Monitor direct: fixed left/right. Monitor group: all left. */
export function MessageBubble({ sender, role, time, side, children }: {
  sender: string; role?: string; time?: string; side: BubbleSide; children: ReactNode;
}) {
  const right = side === 'right';
  return (
    <article className={cn('flex max-w-[72%] gap-2', right ? 'ml-auto flex-row-reverse' : 'mr-auto')}>
      <Avatar name={sender} size="sm" />
      <div className="min-w-0">
        <header className={cn('mb-1 flex items-baseline gap-2 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)]', right && 'flex-row-reverse')}>
          <strong className="text-[var(--text-primary)]">{sender}</strong>
          {role ? <span className="text-[var(--text-secondary)]">{role}</span> : null}
          {time ? <time className={right ? 'text-[var(--message-outgoing-meta)]' : 'text-[var(--text-muted)]'}>{time}</time> : null}
        </header>
        <div className={cn('rounded-[var(--radius-bubble)] px-3 py-2 text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]',
          right ? 'rounded-tr-md bg-[var(--message-outgoing)]' : 'rounded-tl-md bg-[var(--message-incoming)]')}>
          {children}
        </div>
      </div>
    </article>
  );
}
