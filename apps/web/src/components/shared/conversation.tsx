import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Avatar, GroupAvatar } from './avatar';

export function FilterTabs<T extends string>({ tabs, value, onChange, label }: {
  tabs: readonly { value: T; label: string }[]; value: T; onChange: (v: T) => void; label: string;
}) {
  return (
    <div role="tablist" aria-label={label} className="flex gap-4 border-b border-[var(--border-default)] px-4">
      {tabs.map((t) => (
        <button key={t.value} role="tab" aria-selected={value === t.value} onClick={() => onChange(t.value)}
          className={cn('min-h-11 border-b-2 border-transparent text-[13px] text-[var(--text-secondary)] transition-[var(--transition-interactive)]',
            value === t.value && 'border-[var(--action-primary)] font-semibold text-[var(--primary-900)]')}>
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function ConversationListItem({ title, preview, time, unread, selected, group, members, onSelect }: {
  title: string; preview?: string; time?: string; unread?: number; selected?: boolean;
  group?: boolean; members?: string[]; onSelect?: () => void;
}) {
  return (
    <button onClick={onSelect} aria-current={selected || undefined}
      className={cn('flex w-full items-center gap-3 border-b border-[var(--bg-subtle)] px-4 py-3 text-left transition-[var(--transition-interactive)] hover:bg-[var(--bg-hover)]',
        selected && 'bg-[var(--bg-selected)]')}>
      {group ? <GroupAvatar members={members ?? [title]} memberCount={members?.length ?? 0} /> : <Avatar name={title} />}
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-2">
          <strong className="truncate text-sm text-[var(--text-primary)]">{title}</strong>
          {time ? <time className="shrink-0 text-[11px] text-[var(--text-muted)]">{time}</time> : null}
        </span>
        {preview ? <span className="mt-0.5 block truncate text-[13px] text-[var(--text-secondary)]">{preview}</span> : null}
      </span>
      {unread ? <span aria-label={`${unread} unread`} className="grid min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[11px] font-semibold text-[var(--text-inverse)]">{unread}</span> : null}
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
        <header className={cn('mb-1 flex items-baseline gap-2 text-[11px]', right && 'flex-row-reverse')}>
          <strong className="text-[var(--text-primary)]">{sender}</strong>
          {role ? <span className="text-[var(--text-secondary)]">{role}</span> : null}
          {time ? <time className={right ? 'text-[var(--message-outgoing-meta)]' : 'text-[var(--text-muted)]'}>{time}</time> : null}
        </header>
        <div className={cn('rounded-[var(--radius-bubble)] px-3 py-2 text-[15px] leading-6 text-[var(--text-primary)] shadow-[var(--shadow-xs)]',
          right ? 'rounded-tr-md bg-[var(--message-outgoing)]' : 'rounded-tl-md bg-[var(--message-incoming)]')}>
          {children}
        </div>
      </div>
    </article>
  );
}
