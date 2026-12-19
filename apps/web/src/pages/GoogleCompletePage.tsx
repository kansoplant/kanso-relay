import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ROLE_LABELS, type IdentityApi } from '@/lib/identity-api';
import { useGoogleComplete } from './use-google-complete';

export interface GoogleCompletePageProps {
  /** Injected identity client for tests; defaults to the public client. */
  api?: IdentityApi;
  /** Navigation seam for tests; defaults to a full-page navigation. */
  navigate?: (url: string) => void;
}

/**
 * Google invite completion (M9 Slice 2): Better Auth returns the
 * browser here (`/accept-invite/google-complete`) after social
 * sign-in. Logic: use-google-complete.ts.
 */
export function GoogleCompletePage({ api, navigate }: GoogleCompletePageProps) {
  const { done, error, go } = useGoogleComplete({ api, navigate });

  return (
    <main className="flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] px-[var(--space-4)] py-[var(--space-6)]">
      <div className="flex w-full max-w-sm min-w-0 flex-col gap-[var(--space-4)] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-6)] shadow-[var(--shadow-sm)]">
        <div>
          <div aria-hidden className="mb-[var(--space-3)] grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]">K</div>
          <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">
            Chấp nhận lời mời
          </h1>
        </div>

        {!done && !error && (
          <div role="status" aria-label="Đang hoàn tất chấp nhận lời mời" className="flex flex-col gap-[var(--space-3)]">
            <p className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
              Đang hoàn tất chấp nhận lời mời bằng tài khoản Google…
            </p>
            <Skeleton className="h-5 w-3/4" />
            <Skeleton className="h-11 w-full" />
          </div>
        )}

        {error && (
          <>
            <p role="alert" className="rounded-[var(--radius-md)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]">
              {error}
            </p>
            <Button type="button" variant="outline" onClick={() => go('/')}>
              Về trang đăng nhập
            </Button>
          </>
        )}

        {done && (
          <div className="flex flex-col gap-[var(--space-3)]">
            <p role="status" className="flex items-start gap-[var(--space-2)] rounded-[var(--radius-md)] bg-[var(--status-success-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-success)]">
              <svg aria-hidden viewBox="0 0 24 24" className="mt-0.5 size-[var(--icon-sm)] shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m4 12.5 5 5L20 6.5" />
              </svg>
              Đã chấp nhận lời mời
              {done.role ? <> với vai trò <strong>{ROLE_LABELS[done.role]}</strong></> : null}.
              Bạn đã đăng nhập bằng Google.
            </p>
            <Button type="button" onClick={() => go(done.redirectTo ?? '/')}>Tiếp tục</Button>
          </div>
        )}
      </div>
    </main>
  );
}
