/** Shared sign-in card frame (KANSO tokens) for human auth pages. */
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';

export const authLabelCls =
  'flex flex-col gap-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]';

export const authErrorCls =
  'rounded-[var(--radius-md)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]';

export const authNoteCls =
  'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]';

export function AuthCard({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] px-[var(--space-4)] py-[var(--space-6)]">
      <div className="flex w-full max-w-sm min-w-0 flex-col gap-[var(--space-4)] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-6)] shadow-[var(--shadow-sm)]">
        <div>
          <div
            aria-hidden
            className="mb-[var(--space-3)] grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]"
          >
            K
          </div>
          <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">
            {title}
          </h1>
          {subtitle ? (
            <p className={`mt-[var(--space-1)] ${authNoteCls}`}>{subtitle}</p>
          ) : null}
        </div>
        {children}
      </div>
    </main>
  );
}

export function GoogleMark() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]">
      <path fill="#4285F4" d="M23.5 12.3c0-.9-.1-1.5-.3-2.2H12v4.3h6.5c-.1 1.1-.8 2.7-2.4 3.8l3.7 2.9c2.3-2.1 3.7-5.1 3.7-8.8z" />
      <path fill="#34A853" d="M12 24c3.2 0 5.9-1.1 7.9-2.9l-3.7-2.9c-1 .7-2.4 1.2-4.2 1.2-3.2 0-5.9-2.1-6.8-5l-3.9 3C3.3 21.3 7.3 24 12 24z" />
      <path fill="#FBBC05" d="M5.2 14.4c-.2-.7-.4-1.5-.4-2.4s.1-1.7.4-2.4l-3.9-3C.5 8.2 0 10 0 12s.5 3.8 1.3 5.4l3.9-3z" />
      <path fill="#EA4335" d="M12 4.7c1.8 0 3 .8 3.7 1.4l3.3-3.2C17.9 1.1 15.2 0 12 0 7.3 0 3.3 2.7 1.3 6.6l3.9 3c.9-2.8 3.6-4.9 6.8-4.9z" />
    </svg>
  );
}

export function GoogleButton({
  busy,
  onClick,
}: {
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <Button type="button" variant="outline" disabled={busy} onClick={onClick}>
      <GoogleMark />
      {busy ? 'Đang chuyển tới Google…' : 'Đăng nhập bằng Google'}
    </Button>
  );
}
