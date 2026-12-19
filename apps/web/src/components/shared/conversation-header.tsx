import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';

/**
 * Conversation header (Owner chốt 2026-12-19): title left; right
 * side actions slot (people icon in Monitor), then the right-rail
 * toggle. Messages passes no people action in Slice 3 — adding
 * members is the group-creation slice, no fake control.
 */
export function ConversationHeader({
  title, subtitle, onBack, actions, railOpen, onOpenRail,
}: {
  title: string;
  subtitle: string;
  onBack?: () => void;
  actions?: ReactNode;
  railOpen: boolean;
  onOpenRail: () => void;
}) {
  return (
    <header className="flex items-center gap-[var(--space-3)] border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-4)] py-[var(--space-3)]">
      {onBack && (
        <Button type="button" variant="ghost" size="icon"
          aria-label="Back to conversations" className="min-h-11 min-w-11 lg:hidden"
          onClick={onBack}>
          ‹
        </Button>
      )}
      <div className="min-w-0 flex-1">
        <h2 className="truncate font-semibold text-[var(--text-primary)]">{title}</h2>
        <p className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
          {subtitle}
        </p>
      </div>
      {actions}
      <Button type="button" variant="ghost" aria-expanded={railOpen}
        aria-label="Conversation information" className="min-h-11 xl:hidden"
        onClick={onOpenRail}>
        Thông tin
      </Button>
    </header>
  );
}

/** People icon button: add observer (Monitor only, capability-gated). */
export function PeopleButton({ label, onClick }: {
  label: string;
  onClick: () => void;
}) {
  return (
    <Button type="button" variant="ghost" size="icon" aria-label={label}
      title={label} className="min-h-11 min-w-11 text-[var(--icon-color)]"
      onClick={onClick}>
      <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]"
        fill="none" stroke="currentColor" strokeWidth="1.75"
        strokeLinecap="round" strokeLinejoin="round">
        <circle cx="9" cy="8" r="3.5" />
        <path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5" />
        <path d="M18.5 5.5v5M16 8h5" />
      </svg>
    </Button>
  );
}
