import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

export type RailTab = 'info' | 'documents' | 'activity';
const tabs: { value: RailTab; label: string }[] = [
  { value: 'info', label: 'Thông tin' },
  { value: 'documents', label: 'Tài liệu' },
  { value: 'activity', label: 'Hoạt động' },
];

/** Right rail: always present on desktop; panel/sheet on narrow screens (slice 2 shell). */
export function RightRail({ tab, onTabChange, children }: {
  tab: RailTab; onTabChange: (t: RailTab) => void; children: ReactNode;
}) {
  return (
    <aside aria-label="Thông tin hội thoại" className="flex h-full min-h-0 w-[min(var(--right-rail-width),var(--right-rail-sheet-max))] shrink-0 flex-col border-l border-[var(--border-default)] bg-[var(--bg-surface)]">
      <div role="tablist" aria-label="Cột phải" className="flex shrink-0 border-b border-[var(--border-default)] px-2">
        {tabs.map((t) => (
          <button key={t.value} role="tab" aria-selected={tab === t.value} onClick={() => onTabChange(t.value)}
            className={cn('min-h-11 flex-1 border-b-2 border-transparent text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]',
              tab === t.value && 'border-[var(--action-primary)] font-semibold text-[var(--primary-900)]')}>
            {t.label}
          </button>
        ))}
      </div>
      <div data-rail-scroll className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">{children}</div>
    </aside>
  );
}

/** Compact SaaS activity row. Label is a pure Relay event + actor; ACK is transport only. */
export function ActivityRow({ event, actor, time }: { event: string; actor: string; time?: string }) {
  return (
    <div className="flex min-h-[var(--activity-row-min-height)] items-center gap-[var(--activity-row-gap)] border-b border-[var(--bg-subtle)] px-[var(--activity-row-padding-x)] py-[var(--activity-row-padding-y)]">
      <span aria-hidden className="grid size-[var(--activity-icon-box)] shrink-0 place-items-center text-[var(--icon-color)]">
        <svg viewBox="0 0 24 24" className="size-[var(--activity-icon-size)]" fill="none" stroke="currentColor" strokeWidth="1.75"><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3" /></svg>
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[length:var(--activity-title-size)] leading-[var(--activity-title-leading)] text-[var(--text-primary)]">{event} · {actor}</span>
        {time ? <time className="block text-[length:var(--activity-meta-size)] leading-[var(--activity-meta-leading)] text-[var(--text-muted)]">{time}</time> : null}
      </span>
    </div>
  );
}

export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="grid place-items-center gap-2 p-8 text-center">
      <svg aria-hidden viewBox="0 0 24 24" className="size-7 text-[var(--icon-color)]" fill="none" stroke="currentColor" strokeWidth="1.75"><path d="M4 5h16v11H9l-5 4z" /></svg>
      <strong className="text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] text-[var(--text-primary)]">{title}</strong>
      {hint ? <span className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">{hint}</span> : null}
    </div>
  );
}
