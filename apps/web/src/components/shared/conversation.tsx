import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { AgentNameTitle } from './agent-name';
import { Avatar, GroupAvatar } from './avatar';

/**
 * Segmented filter tabs (export form): the tabs sit on their own
 * subtle-background track (radius 8, padding 4, border), the
 * selected segment is white with shadow-sm, label 12/16. Roving
 * tabindex + arrow/Home/End; touch target ≥44px below md and
 * on coarse pointers at any width (R5), export height otherwise.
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
      className="flex gap-1 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-1">
      {tabs.map((t, index) => (
          <button key={t.value} role="tab" aria-selected={value === t.value}
            tabIndex={value === t.value ? 0 : -1}
            ref={(el) => { refs.current[index] = el; }}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={() => onChange(t.value)}
            className={cn('coarse-touch-target min-h-11 min-w-0 flex-1 truncate rounded-[var(--radius-xs)] px-2 py-1 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium text-[var(--text-secondary)] [transition:var(--transition-interactive)] hover:text-[var(--text-primary)] md:min-h-0',
              value === t.value
                && 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-sm)]')}>
            {t.label}
          </button>
      ))}
    </div>
  );
}

/**
 * Conversation row (mobile export): stacked group avatar or single
 * avatar, name on the main line, job title small below it (kind +
 * real member count when there is no title), short updated time.
 * No last-message preview, presence or seen state — those have no
 * authorised source and stay hidden (V0 contract §3). Unread badge
 * renders only when the caller passes a real count (kv_
 * notifications); cookie entries pass 0.
 */
export function ConversationListItem({ title, agentTitle, preview, time, timeLabel, unread, selected, group, members, memberCount, onSelect }: {
  title: string;
  /** Job title subline; replaces the kind/count preview. */
  agentTitle?: string | null;
  preview?: string; time?: string;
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
      className={cn('flex w-full items-start gap-3 border-b border-[var(--border-default)] px-4 py-3 text-left [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)]',
        selected && 'bg-[var(--bg-selected)] hover:bg-[var(--bg-selected)]')}>
      <span className="mt-0.5 shrink-0">{group || (members && members.length > 1) ? <GroupAvatar members={members ?? [title]} memberCount={memberCount ?? members?.length ?? 0} hideCount={!group} stacked={2} /> : <Avatar name={title} />}</span>
      <span className="flex min-w-0 flex-1 items-start gap-2">
        <AgentNameTitle className="min-w-0 flex-1" name={title}
          title={agentTitle ?? undefined}
          meta={agentTitle ? undefined : preview} />
        {time ? <time aria-label={timeLabel} className="shrink-0 pt-0.5 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium tabular-nums text-[var(--text-secondary)]">{time}</time> : null}
      </span>
      {unread ? <span aria-label={`${unread} tin chưa đọc`} className="mt-0.5 grid h-5 min-w-5 shrink-0 place-items-center rounded-full bg-[var(--action-primary)] px-1.5 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium text-[var(--text-inverse)]">{unread}</span> : null}
    </button>
  );
}

export type BubbleSide = 'left' | 'right' | 'group';
/**
 * Message bubble. Desktop export: avatar 32 on both sides, name +
 * role above the bubble, time/status below it outside, max 78%
 * (group 82%), padding 16x12, radius 18 with a 6px tail, body
 * 15/21, no shadow. Mobile khung-chat keeps name + time inside
 * the bubble and no avatar on the viewer's own side.
 * `showSender=false` hides the name on the viewer's own messages
 * only — never a fake seen state.
 * `chrome="plain-desktop"` (valid decision card/response, chốt
 * 30/12/2026): from `md` the card stands alone (max 560px) with
 * no avatar, visible name, bubble background or time — name and
 * time stay screen-reader-only, and a Monitor disposition in
 * `meta` stays visible as one short line. Mobile is unchanged.
 */
export function MessageBubble({ sender, role, time, meta, side, showSender = true, chrome = 'bubble', children }: {
  sender: string; role?: string; time?: string; side: BubbleSide;
  /** Short status beside the time, e.g. a Monitor disposition. */
  meta?: ReactNode;
  showSender?: boolean;
  chrome?: 'bubble' | 'plain-desktop';
  children: ReactNode;
}) {
  const right = side === 'right';
  const plain = chrome === 'plain-desktop';
  const nameRow = showSender ? (
    <span className={cn('flex items-center gap-2 px-1', right && 'flex-row-reverse')}>
      <strong className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium text-[var(--text-primary)]">{sender}</strong>
      {role ? <span className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium text-[var(--text-secondary)]">{role}</span> : null}
    </span>
  ) : null;
  return (
    <article data-message-chrome={chrome}
      className={cn('flex items-end gap-2', side === 'group' ? 'max-w-[88%] md:max-w-[82%]' : 'max-w-[88%] md:max-w-[78%]', plain && 'md:w-full md:max-w-[560px] md:gap-0', right ? 'ml-auto flex-row-reverse' : 'mr-auto')}>
      <Avatar name={sender} size="sm" className={cn('shrink-0', right && 'hidden md:inline-grid', plain && 'md:hidden')} />
      <div className={cn('flex min-w-0 flex-col gap-1', plain && 'md:flex-1', right && 'items-end')}>
        {/* md:block + md:sr-only: accessible, not displayed. */}
        <span className={plain ? 'hidden md:block md:sr-only' : 'hidden md:block'}>{nameRow}</span>
        <div className={cn('min-w-0 rounded-[var(--radius-bubble)] px-3 py-2 text-[length:var(--text-body-md)] leading-[var(--leading-body-md)] text-[var(--text-primary)] md:px-4 md:py-3 [&_code]:rounded-[var(--radius-xs)] [&_code]:border [&_code]:border-[var(--border-default)] [&_code]:bg-[var(--bg-surface)] [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[length:var(--text-mono-sm)] [&_code]:leading-[var(--leading-mono-sm)]',
          right ? 'rounded-br-md bg-[var(--message-outgoing)] md:rounded-br-[var(--radius-xs)]' : 'rounded-bl-md bg-[var(--message-incoming)] md:rounded-bl-[var(--radius-xs)]',
          plain && 'md:w-full md:rounded-none md:rounded-br-none md:rounded-bl-none md:bg-transparent md:px-0 md:py-0')}>
          {showSender && (
            <header className="mb-0.5 flex flex-wrap items-baseline gap-x-2 md:hidden">
              <strong className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--primary-900)]">{sender}</strong>
              {role ? <span className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] text-[var(--text-secondary)]">{role}</span> : null}
            </header>
          )}
          <div className="min-w-0 [overflow-wrap:anywhere]">{children}</div>
          {time && !meta ? (
            <time className={cn('mt-1 block text-right text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] md:hidden',
              right ? 'text-[var(--message-outgoing-meta)]' : 'text-[var(--text-muted)]')}>
              {time}
            </time>
          ) : null}
        </div>
        {time || meta ? (
          <span className={cn('px-1 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium tabular-nums',
            // Group dispositions: several labels wrap onto
            // their own lines instead of overflowing/clipping.
            // Plain-desktop: disposition stays visible, the
            // time beside it is screen-reader-only from md;
            // with no meta the whole row is sr-only from md.
            meta ? 'flex flex-wrap items-center gap-x-1'
              : plain ? 'hidden md:block md:sr-only' : 'hidden md:block',
            plain && 'md:px-0',
            right && meta && 'justify-end',
            right ? 'text-[var(--text-secondary)]' : 'text-[var(--text-muted)]')}>
            {time ? (
              <time className={plain && meta ? 'md:sr-only' : undefined}>
                {time}
              </time>
            ) : null}
            {meta}
          </span>
        ) : null}
      </div>
    </article>
  );
}
