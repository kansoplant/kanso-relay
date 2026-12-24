/**
 * Desktop page header (Settings/Profile visual S1, plan mục 0):
 * white bar px24 py16, inner max-w1280, title 22/28/600 +
 * description 13/18. The notification bell (40x40 radius 8) only
 * renders with a real notifications capability — no dead bell,
 * no fake unread count, no "Dữ liệu mô phỏng" badge. Mobile uses
 * the floating app header instead, so this bar is md+ only.
 */
import type { ReactNode } from 'react';
import { NavIcon } from '@/components/shared/nav-icons';
import { cn } from '@/lib/utils';

export function PageHeader({ title, description, actions, bell }: {
  title: string;
  description?: string;
  actions?: ReactNode;
  /** Real notifications capability only; omit to hide the bell. */
  bell?: { unread: number; onOpen: () => void };
}) {
  return (
    <header
      data-page-header
      className="hidden shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-6 py-4 md:block"
    >
      <div className="flex max-w-[1280px] items-center gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-[22px] leading-[28px] font-semibold text-[var(--text-primary)]">
            {title}
          </h1>
          {description && (
            <p className="mt-0.5 text-[13px] leading-[18px] text-[var(--text-secondary)]">
              {description}
            </p>
          )}
        </div>
        {actions}
        {bell && (
          <button
            type="button"
            onClick={bell.onOpen}
            aria-label={bell.unread
              ? `Thông báo, ${bell.unread} thông báo chưa đọc`
              : 'Thông báo'}
            className={cn(
              'relative grid size-10 shrink-0 place-items-center',
              'rounded-[var(--radius-sm)] text-[var(--text-secondary)]',
              'hover:bg-[var(--bg-hover)]',
              'focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
            )}
          >
            <NavIcon route="notifications" />
            {bell.unread ? (
              <span
                aria-hidden
                className="absolute right-0 top-0 grid min-w-5 place-items-center rounded-full bg-[var(--action-primary)] px-1 text-[12px] leading-[14px] font-semibold text-[var(--text-inverse)]"
              >
                {bell.unread}
              </span>
            ) : null}
          </button>
        )}
      </div>
    </header>
  );
}
