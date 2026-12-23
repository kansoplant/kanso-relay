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
  title, subtitle, members, group, readOnly = false, onBack, actions, railOpen, onOpenRail,
}: {
  title: string;
  subtitle: string;
  /** Monitor read-only badge (export); only with a real grant. */
  readOnly?: boolean;
  /** Member names for the header avatar; omitted = title avatar. */
  members?: string[];
  group?: boolean;
  onBack?: () => void;
  actions?: ReactNode;
  railOpen: boolean;
  onOpenRail: () => void;
}) {
  return (
    <header className="flex shrink-0 items-center gap-3 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 md:h-16 md:px-5 md:py-0">
      {onBack && (
        <button type="button" aria-label="Quay lại danh sách hội thoại"
          className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] md:hidden"
          onClick={onBack}>
          <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]"
            fill="none" stroke="currentColor" strokeWidth="1.75"
            strokeLinecap="round" strokeLinejoin="round">
            <path d="m14.5 5.5-6.5 6.5 6.5 6.5" />
          </svg>
        </button>
      )}
      {members && members.length > 1
        ? <GroupAvatar members={members} memberCount={members.length} hideCount={!group} stacked={2} />
        : <Avatar name={title} />}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <h2 className="line-clamp-2 text-[length:var(--text-headline)] leading-[var(--leading-headline)] font-semibold tracking-[-0.01em] text-[var(--text-primary)] [overflow-wrap:anywhere] md:line-clamp-1 md:truncate">{title}</h2>
          {readOnly && (
            <span role="status" className="hidden shrink-0 items-center gap-1 md:inline-flex rounded-[var(--radius-xs)] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium text-[var(--text-secondary)]">
              <svg aria-hidden viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg>
              Chỉ xem
            </span>
          )}
        </div>
        <p className="truncate text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium text-[var(--text-secondary)]">
          {subtitle}
        </p>
      </div>
      {actions}
      <button type="button" aria-expanded={railOpen}
        aria-haspopup="dialog"
        aria-label="Chi tiết hội thoại"
        className="coarse-touch-target grid min-h-11 min-w-11 shrink-0 place-items-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] md:size-10 md:min-h-10 md:min-w-10 xl:hidden"
        onClick={onOpenRail}>
        <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]"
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
      className="coarse-touch-target grid min-h-11 min-w-11 shrink-0 place-items-center rounded-[var(--radius-sm)] text-[var(--icon-color)] hover:bg-[var(--bg-hover)] md:size-10 md:min-h-10 md:min-w-10"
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
