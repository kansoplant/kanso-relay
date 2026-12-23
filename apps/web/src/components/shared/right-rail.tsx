import {
  useRef, type KeyboardEvent, type ReactNode,
} from 'react';
import { cn } from '@/lib/utils';
import type { useRailSlideover } from './use-rail-slideover';

export { useRailSlideover } from './use-rail-slideover';
export type { RailPhase } from './use-rail-slideover';

export type RailTab = 'info' | 'documents' | 'activity';
const tabs: { value: RailTab; label: string }[] = [
  { value: 'info', label: 'Thông tin' },
  { value: 'documents', label: 'File' },
  { value: 'activity', label: 'Hoạt động' },
];

/**
 * Right rail content: segmented Thông tin / File / Hoạt động tabs
 * (slide-over export form, roving tabindex + arrows/Home/End).
 * Static column on desktop; inside the slide-over below xl.
 */
export function RightRail({ tab, onTabChange, children }: {
  tab: RailTab; onTabChange: (t: RailTab) => void; children: ReactNode;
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
    onTabChange(tabs[next].value);
    refs.current[next]?.focus();
  };
  return (
    <aside aria-label="Thông tin hội thoại" className="flex min-h-0 w-full flex-1 flex-col bg-[var(--bg-surface)]">
      <div className="shrink-0 border-b border-[var(--border-default)] px-3 py-2">
        <div role="tablist" aria-label="Nội dung chi tiết"
          className="flex gap-1 rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-1">
          {tabs.map((t, index) => (
            <button key={t.value} role="tab" aria-selected={tab === t.value}
              tabIndex={tab === t.value ? 0 : -1}
              ref={(el) => { refs.current[index] = el; }}
              onKeyDown={(event) => onKeyDown(event, index)}
              onClick={() => onTabChange(t.value)}
              className={cn('min-h-11 min-w-0 flex-1 truncate rounded-[var(--radius-sm)] px-2 text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)] [transition:var(--transition-interactive)]',
                tab === t.value
                  && 'bg-[var(--bg-surface)] font-semibold text-[var(--primary-900)] shadow-[var(--shadow-xs)]')}>
              {t.label}
            </button>
          ))}
        </div>
      </div>
      <div data-rail-scroll role="tabpanel"
        aria-label={tabs.find((t) => t.value === tab)?.label}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">{children}</div>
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


/**
 * Slide-over panel (mobile-chat-slideover export): slides in from
 * the right over a fading backdrop below xl; static column at xl.
 * Header is Quay lại + "Chi tiết hội thoại". During exiting the
 * panel takes no new pointer interaction; reopening is the state
 * machine's job (see use-rail-slideover). Backdrop click closes
 * normally (animated, focus returns to the opener).
 */
export function RailSlideover({ rail, tab, onTabChange, children }: {
  rail: ReturnType<typeof useRailSlideover>;
  tab: RailTab;
  onTabChange: (t: RailTab) => void;
  children: ReactNode;
}) {
  const { phase, entered, modal, closeRail, closeRef, containerRef } = rail;
  const active = phase !== 'closed';
  return (
    <>
      {active && (
        <div data-rail-backdrop aria-hidden onClick={closeRail}
          className={cn('fixed inset-0 z-40 bg-[var(--overlay-backdrop)] transition-opacity duration-[var(--motion-normal)] ease-[var(--ease-standard)] motion-reduce:transition-none xl:hidden',
            entered ? 'opacity-100' : 'opacity-0')} />
      )}
      <div ref={containerRef} data-rail-panel data-phase={phase}
        role={modal && active ? 'dialog' : undefined}
        aria-modal={(modal && active) || undefined}
        aria-label={modal && active ? 'Chi tiết hội thoại' : undefined}
        onTransitionEnd={rail.onTransitionEnd}
        className={active
          ? cn('fixed inset-y-0 right-0 z-50 flex min-h-0 w-[min(var(--right-rail-width),var(--right-rail-sheet-max))] flex-col border-l border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[var(--shadow-lg)] transition-transform duration-[var(--motion-normal)] ease-[var(--ease-emphasized)] motion-reduce:transition-none xl:static xl:h-full xl:w-auto xl:translate-x-0 xl:shadow-none xl:transition-none',
            entered ? 'translate-x-0' : 'translate-x-full',
            phase === 'exiting' && 'pointer-events-none')
          : 'hidden min-h-0 flex-col border-l border-[var(--border-default)] xl:flex xl:h-full'}>
        {active && (
          <header className="flex min-h-14 shrink-0 items-center gap-1 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-2 pt-[env(safe-area-inset-top)] xl:hidden">
            <button ref={closeRef} type="button" onClick={closeRail}
              aria-label="Đóng chi tiết hội thoại"
              className="flex min-h-11 items-center gap-0.5 rounded-[var(--radius-md)] px-2 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">
              <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]"
                fill="none" stroke="currentColor" strokeWidth="1.75"
                strokeLinecap="round" strokeLinejoin="round">
                <path d="m14.5 5.5-6.5 6.5 6.5 6.5" />
              </svg>
              Quay lại
            </button>
            <h2 className="min-w-0 flex-1 truncate font-semibold text-[var(--text-primary)]">
              Chi tiết hội thoại
            </h2>
          </header>
        )}
        <RightRail tab={tab} onTabChange={onTabChange}>
          {children}
        </RightRail>
      </div>
    </>
  );
}
