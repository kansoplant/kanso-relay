import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError, describeApiError } from '@/lib/api';
import {
  publicIdentityApi, ROLE_LABELS,
  type AcceptInviteResult, type IdentityApi,
} from '@/lib/identity-api';

export interface GoogleCompletePageProps {
  /** Injected identity client for tests; defaults to the public client. */
  api?: IdentityApi;
  /** Navigation seam for tests; defaults to a full-page navigation. */
  navigate?: (url: string) => void;
}

function completeError(err: unknown): string {
  if (err instanceof ApiError) {
    const code = err.details?.identityCode;
    if (code === 'invite_email_mismatch' || err.status === 403) {
      return 'Email Google vừa đăng nhập không khớp email được mời. Hãy mở lại liên kết mời và chọn đúng tài khoản Google.';
    }
    if (code === 'invite_binding_expired' || err.status === 410) {
      return 'Phiên chấp nhận lời mời đã hết hạn. Hãy mở lại liên kết trong email mời để bắt đầu lại.';
    }
    if (err.status === 401) {
      return 'Chưa có phiên đăng nhập Google. Hãy mở lại liên kết trong email mời để bắt đầu lại.';
    }
    if ([404, 409].includes(err.status)) {
      return 'Lời mời không còn hiệu lực — có thể đã được dùng hoặc đã bị thu hồi. Hãy xin lời mời mới.';
    }
  }
  return describeApiError(err);
}

/**
 * Google invite completion (M9 Slice 2): Better Auth returns the
 * browser here (`/accept-invite/google-complete`) after social
 * sign-in. The one-time binding cookie + Google session are
 * consumed by POST /identity/invites/accept/google/complete —
 * exactly once, so the effect is ref-guarded against StrictMode
 * double-invocation.
 */
export function GoogleCompletePage({ api: injected, navigate }: GoogleCompletePageProps) {
  const api = useMemo(() => injected ?? publicIdentityApi(), [injected]);
  const go = navigate ?? ((url: string) => window.location.assign(url));
  const started = useRef(false);
  const [done, setDone] = useState<AcceptInviteResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    api.completeGoogleAccept()
      .then((result) => setDone(result))
      .catch((err: unknown) => setError(completeError(err)));
  }, [api]);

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
