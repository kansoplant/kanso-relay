import {
  useEffect, useRef, useState,
  type KeyboardEvent, type ReactNode,
} from 'react';
import { cn } from '@/lib/utils';

export type RailTab = 'info' | 'documents' | 'activity';
const tabs: { value: RailTab; label: string }[] = [
  { value: 'info', label: 'Thông tin' },
  { value: 'documents', label: 'File' },
  { value: 'activity', label: 'Hoạt động' },
];

/** Right rail: always present on desktop; panel/sheet on narrow screens (slice 2 shell). */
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
    <aside aria-label="Thông tin hội thoại" className="flex h-full min-h-0 w-[min(var(--right-rail-width),var(--right-rail-sheet-max))] shrink-0 flex-col border-l border-[var(--border-default)] bg-[var(--bg-surface)]">
      <div role="tablist" aria-label="Cột phải" className="flex shrink-0 border-b border-[var(--border-default)] px-2">
        {tabs.map((t, index) => (
          <button key={t.value} role="tab" aria-selected={tab === t.value}
            tabIndex={tab === t.value ? 0 : -1}
            ref={(el) => { refs.current[index] = el; }}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={() => onTabChange(t.value)}
            className={cn('min-h-11 flex-1 border-b-2 border-transparent text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]',
              tab === t.value && 'border-[var(--action-primary)] font-semibold text-[var(--primary-900)]')}>
            {t.label}
          </button>
        ))}
      </div>
      <div data-rail-scroll role="tabpanel"
        aria-label={tabs.find((t) => t.value === tab)?.label}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">{children}</div>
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
 * Right-rail slide-over state (mobile/tablet): dialog semantics,
 * Escape closes, focus moves to Đóng on open and returns to the
 * opener on close. Context change (mode/thread/identity) closes
 * it so no stale rail content survives a permission change.
 */
export function useRailSlideover(resetDeps: unknown[]) {
  const [railOpen, setRailOpen] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const openRail = () => {
    returnFocusRef.current = document.activeElement as HTMLElement | null;
    setRailOpen(true);
  };
  const closeRail = () => {
    setRailOpen(false);
    returnFocusRef.current?.focus?.();
  };
  useEffect(() => { setRailOpen(false); }, resetDeps);
  useEffect(() => {
    if (!railOpen) return;
    closeRef.current?.focus();
    // Modal only below xl (slide-over); at xl the rail is a static
    // column, so focus must not be trapped there.
    const isModal = () => typeof window.matchMedia !== 'function'
      || window.matchMedia('(max-width: 1279px)').matches;
    const focusables = () => Array.from(
      containerRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), a[href], input:not([disabled]), '
        + 'select:not([disabled]), textarea:not([disabled]), '
        + '[tabindex]:not([tabindex="-1"])') ?? [])
      .filter((el) => !el.closest('[hidden]'));
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') { closeRail(); return; }
      if (event.key !== 'Tab' || !isModal()) return;
      const items = focusables();
      if (items.length === 0) { event.preventDefault(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (!active || !containerRef.current?.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault(); first.focus();
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!isModal()) return;
      const target = event.target as Node | null;
      if (target && containerRef.current
        && !containerRef.current.contains(target)) {
        closeRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [railOpen]);
  return { railOpen, openRail, closeRail, closeRef, containerRef };
}

export function RailSlideover({ rail, tab, onTabChange, children }: {
  rail: ReturnType<typeof useRailSlideover>;
  tab: RailTab;
  onTabChange: (t: RailTab) => void;
  children: ReactNode;
}) {
  const { railOpen, closeRail, closeRef, containerRef } = rail;
  return (
    <div ref={containerRef} role={railOpen ? 'dialog' : undefined}
      aria-modal={railOpen || undefined}
      aria-label={railOpen ? 'Thông tin hội thoại' : undefined}
      className={railOpen
        ? 'fixed inset-y-0 right-0 z-40 flex min-h-0 shadow-[var(--shadow-lg)] xl:static xl:h-full xl:shadow-none'
        : 'hidden min-h-0 xl:flex xl:h-full'}>
      <RightRail tab={tab} onTabChange={onTabChange}>
        {railOpen && (
          <button ref={closeRef} type="button"
            className="mb-2 min-h-11 xl:hidden"
            onClick={closeRail}>Đóng</button>
        )}
        {children}
      </RightRail>
    </div>
  );
}
