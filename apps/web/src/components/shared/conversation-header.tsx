import type { ReactNode } from 'react';
import { Avatar, GroupAvatar } from './avatar';

/**
 * Conversation header (khung-chat export): back to list on mobile,
 * stacked/single avatar, title that wraps instead of truncating
 * away, one compact subtitle line, then actions and the ⓘ button
 * that opens the detail slide-over. No in-thread search button —
 * there is no full-text capability to back it (plan M0.2).
 */
export function ConversationHeader({
  title, subtitle, members, group, onBack, actions, railOpen, onOpenRail,
}: {
  title: string;
  subtitle: string;
  /** Member names for the header avatar; omitted = title avatar. */
  members?: string[];
  group?: boolean;
  onBack?: () => void;
  actions?: ReactNode;
  railOpen: boolean;
  onOpenRail: () => void;
}) {
  return (
    <header className="flex items-center gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 sm:px-4">
      {onBack && (
        <button type="button" aria-label="Quay lại danh sách hội thoại"
          className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded-[var(--radius-md)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] lg:hidden"
          onClick={onBack}>
          <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]"
            fill="none" stroke="currentColor" strokeWidth="1.75"
            strokeLinecap="round" strokeLinejoin="round">
            <path d="m14.5 5.5-6.5 6.5 6.5 6.5" />
          </svg>
        </button>
      )}
      {group && members && members.length > 0
        ? <GroupAvatar members={members} memberCount={members.length} size="sm" />
        : <Avatar name={title} size="sm" />}
      <div className="min-w-0 flex-1">
        <h2 className="line-clamp-2 font-semibold text-[var(--text-primary)] [overflow-wrap:anywhere]">{title}</h2>
        <p className="truncate text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
          {subtitle}
        </p>
      </div>
      {actions}
      <button type="button" aria-expanded={railOpen}
        aria-haspopup="dialog"
        aria-label="Chi tiết hội thoại"
        className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] xl:hidden"
        onClick={onOpenRail}>
        <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-lg)]"
          fill="none" stroke="currentColor" strokeWidth="1.75"
          strokeLinecap="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 11v5" />
          <circle cx="12" cy="8" r="0.5" fill="currentColor" />
        </svg>
      </button>
    </header>
  );
}

/** People icon button: add observer (Monitor only, capability-gated). */
export function PeopleButton({ label, onClick }: {
  label: string;
  onClick: () => void;
}) {
  return (
    <button type="button" aria-label={label} title={label}
      className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded-[var(--radius-md)] text-[var(--icon-color)] hover:bg-[var(--bg-hover)]"
      onClick={onClick}>
      <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]"
        fill="none" stroke="currentColor" strokeWidth="1.75"
        strokeLinecap="round" strokeLinejoin="round">
        <circle cx="9" cy="8" r="3.5" />
        <path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5" />
        <path d="M18.5 5.5v5M16 8h5" />
      </svg>
    </button>
  );
}
