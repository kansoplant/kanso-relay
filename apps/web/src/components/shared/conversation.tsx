import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { Avatar, GroupAvatar } from './avatar';

/**
 * Segmented filter tabs (mobile export form): one track, the
 * selected segment is raised. Roving tabindex + arrow/Home/End
 * keys (WAI-ARIA tabs pattern), touch target ≥44px.
 */
export function FilterTabs<T extends string>({ tabs, value, onChange, label }: {
  tabs: readonly { value: T; label: string }[]; value: T; onChange: (v: T) => void; label: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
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
    <div role="tablist" aria-label={label}
      className="flex gap-1 rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-1">
      {tabs.map((t, index) => (
          <button key={t.value} role="tab" aria-selected={value === t.value}
            tabIndex={value === t.value ? 0 : -1}
            ref={(el) => { refs.current[index] = el; }}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={() => onChange(t.value)}
            className={cn('min-h-11 min-w-0 flex-1 truncate rounded-[var(--radius-sm)] px-2 text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)] [transition:var(--transition-interactive)]',
              value === t.value
                && 'bg-[var(--bg-surface)] font-semibold text-[var(--primary-900)] shadow-[var(--shadow-xs)]')}>
            {t.label}
          </button>
      ))}
    </div>
  );
}

/**
 * Conversation row (mobile export): stacked group avatar or single
 * avatar, title, kind + real member count line, short updated
 * time. No last-message preview, presence or seen state — those
 * have no authorised source and stay hidden (V0 contract §3).
 * Unread badge renders only when the caller passes a real count
 * (kv_ notifications); cookie entries pass 0.
 */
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
      className={cn('flex min-h-16 w-full items-center gap-3 border-b border-[var(--bg-subtle)] px-4 py-3 text-left [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)]',
        selected && 'bg-[var(--bg-selected)]')}>
      {group ? <GroupAvatar members={members ?? [title]} memberCount={memberCount ?? members?.length ?? 0} /> : <Avatar name={title} />}
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-2">
          <strong className="min-w-0 truncate text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] font-semibold text-[var(--text-primary)]">{title}</strong>
          {time ? <time aria-label={timeLabel} className="shrink-0 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">{time}</time> : null}
        </span>
        {preview ? <span className="mt-0.5 block truncate text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">{preview}</span> : null}
      </span>
      {unread ? <span aria-label={`${unread} tin chưa đọc`} className="grid min-w-5 shrink-0 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-semibold text-[var(--text-inverse)]">{unread}</span> : null}
    </button>
  );
}

export type BubbleSide = 'left' | 'right' | 'group';
/**
 * Message bubble (khung-chat export): sender name and time live
 * inside the bubble; width is roomy on mobile, capped on desktop.
 * Messages: human right. Monitor direct: fixed left/right.
 * Monitor group: all left. `showSender=false` hides the name on
 * the viewer's own messages only — never a fake seen state.
 */
export function MessageBubble({ sender, role, time, side, showSender = true, children }: {
  sender: string; role?: string; time?: string; side: BubbleSide;
  showSender?: boolean; children: ReactNode;
}) {
  const right = side === 'right';
  return (
    <article className={cn('flex max-w-[88%] gap-2 md:max-w-[72%]', right ? 'ml-auto flex-row-reverse' : 'mr-auto')}>
      {!right && <Avatar name={sender} size="sm" className="mt-1" />}
      <div className={cn('min-w-0 rounded-[var(--radius-bubble)] px-3 py-2 text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]',
        right ? 'rounded-br-md bg-[var(--message-outgoing)]' : 'rounded-bl-md bg-[var(--message-incoming)]')}>
        {showSender && (
          <header className="mb-0.5 flex flex-wrap items-baseline gap-x-2">
            <strong className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--primary-900)]">{sender}</strong>
            {role ? <span className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] text-[var(--text-secondary)]">{role}</span> : null}
          </header>
        )}
        <div className="min-w-0 [overflow-wrap:anywhere]">{children}</div>
        {time ? (
          <time className={cn('mt-1 block text-right text-[length:var(--text-caption2)] leading-[var(--leading-caption2)]',
            right ? 'text-[var(--message-outgoing-meta)]' : 'text-[var(--text-muted)]')}>
            {time}
          </time>
        ) : null}
      </div>
    </article>
  );
}
