import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError, describeApiError } from '@/lib/api';
import {
  publicIdentityApi, ROLE_LABELS,
  type AcceptInviteResult, type IdentityApi, type InvitePreview,
} from '@/lib/identity-api';

export interface AcceptInvitePageProps {
  /** Invite token captured from the URL; null when the link lost it. */
  token: string | null;
  /** Injected identity client for tests; defaults to the public client. */
  api?: IdentityApi;
  /** Navigation seam for tests; defaults to a full-page navigation. */
  navigate?: (url: string) => void;
}

const inputCls =
  'min-h-[var(--touch-target-min)] w-full min-w-0 rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-3)] font-normal text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)] focus:ring-2 focus:ring-[var(--primary-200)]';
const labelCls =
  'flex flex-col gap-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]';

function GoogleMark() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]">
      <path fill="#4285F4" d="M23.5 12.3c0-.9-.1-1.5-.3-2.2H12v4.3h6.5c-.1 1.1-.8 2.7-2.4 3.8l3.7 2.9c2.3-2.1 3.7-5.1 3.7-8.8z" />
      <path fill="#34A853" d="M12 24c3.2 0 5.9-1.1 7.9-2.9l-3.7-2.9c-1 .7-2.4 1.2-4.2 1.2-3.2 0-5.9-2.1-6.8-5l-3.9 3C3.3 21.3 7.3 24 12 24z" />
      <path fill="#FBBC05" d="M5.2 14.4c-.2-.7-.4-1.5-.4-2.4s.1-1.7.4-2.4l-3.9-3C.5 8.2 0 10 0 12s.5 3.8 1.3 5.4l3.9-3z" />
      <path fill="#EA4335" d="M12 4.7c1.8 0 3 .8 3.7 1.4l3.3-3.2C17.9 1.1 15.2 0 12 0 7.3 0 3.3 2.7 1.3 6.6l3.9 3c.9-2.8 3.6-4.9 6.8-4.9z" />
    </svg>
  );
}

/**
 * Public accept-invite page (M9 Slice 2). Token comes from the URL
 * fragment (mail link) and is stripped from history by App; the
 * preview shows the preset role and invited email. Accept by
 * setting a password, or via Google — either way the account email
 * must be exactly the invited email. There is no password-less
 * accept: an existing account keeps its old password (the server
 * reports `signedIn: false` then).
 */
export function AcceptInvitePage({ token, api: injected, navigate }: AcceptInvitePageProps) {
  const api = useMemo(() => injected ?? publicIdentityApi(), [injected]);
  const go = navigate ?? ((url: string) => window.location.assign(url));
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(
    token ? null : 'Liên kết mời thiếu mã xác nhận — hãy mở lại liên kết trong email mời, hoặc xin lời mời mới.',
  );
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'password' | 'google' | null>(null);
  const [done, setDone] = useState<AcceptInviteResult | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    api.previewInvite(token)
      .then((result) => { if (!cancelled) setPreview(result); })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(
          err instanceof ApiError && [404, 409, 410].includes(err.status)
            ? 'Lời mời không còn hiệu lực — có thể đã hết hạn, đã được dùng hoặc đã bị thu hồi. Hãy xin lời mời mới.'
            : describeApiError(err),
        );
      });
    return () => { cancelled = true; };
  }, [api, token]);

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    if (password.length < 8) { setError('Mật khẩu cần ít nhất 8 ký tự.'); return; }
    if (password !== confirm) { setError('Hai lần nhập mật khẩu chưa khớp.'); return; }
    setBusy('password');
    setError(null);
    try {
      const result = await api.acceptInvite(token, password, {
        displayName: displayName.trim() || undefined,
        email: preview?.email ?? undefined,
      });
      setDone(result);
    } catch (err) {
      setError(describeApiError(err));
    } finally {
      setBusy(null);
    }
  };

  const submitGoogle = async () => {
    if (!token) return;
    setBusy('google');
    setError(null);
    try {
      await api.startGoogleAccept(token, go);
    } catch (err) {
      setError(describeApiError(err));
      setBusy(null);
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] px-[var(--space-4)] py-[var(--space-6)]">
      <div className="flex w-full max-w-sm min-w-0 flex-col gap-[var(--space-4)] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-6)] shadow-[var(--shadow-sm)]">
        <div>
          <div aria-hidden className="mb-[var(--space-3)] grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]">K</div>
          <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">
            Chấp nhận lời mời
          </h1>
        </div>

        {!preview && !loadError && (
          <div role="status" aria-label="Đang kiểm tra lời mời" className="flex flex-col gap-[var(--space-3)]">
            <Skeleton className="h-5 w-3/4" />
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
          </div>
        )}

        {loadError && (
          <p role="alert" className="rounded-[var(--radius-md)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]">
            {loadError}
          </p>
        )}

        {preview && done === null && (
          <>
            <p className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
              Bạn được mời tham gia{' '}
              <strong className="text-[var(--text-primary)]">{preview.organizationName ?? 'KANSO Relay'}</strong>{' '}
              với vai trò{' '}
              <strong className="text-[var(--text-primary)]">{ROLE_LABELS[preview.role]}</strong>.
            </p>
            <p className="rounded-[var(--radius-md)] bg-[var(--status-info-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">
              Hãy dùng <strong>đúng địa chỉ email đã được mời</strong>
              {(preview.email ?? preview.emailMasked)
                ? <> (<span className="break-all">{preview.email ?? preview.emailMasked}</span>)</>
                : null}.
              Email khác sẽ không chấp nhận được lời mời này — kể cả khi đăng nhập bằng Google.
            </p>

            {preview.googleAvailable && (
              <>
                <Button type="button" variant="outline" disabled={busy !== null} onClick={() => void submitGoogle()}>
                  <GoogleMark />
                  {busy === 'google' ? 'Đang chuyển tới Google…' : 'Tiếp tục với Google'}
                </Button>
                <div aria-hidden className="flex items-center gap-[var(--space-3)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
                  <span className="h-px flex-1 bg-[var(--border-default)]" /> hoặc đặt mật khẩu <span className="h-px flex-1 bg-[var(--border-default)]" />
                </div>
              </>
            )}
            {error && busy === null && (
              <p role="alert" className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]">
                {error}
              </p>
            )}

            <form onSubmit={(e) => void submitPassword(e)} noValidate className="flex flex-col gap-[var(--space-3)]">
              <label className={labelCls}>
                Tên hiển thị (không bắt buộc)
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  autoComplete="name"
                  maxLength={80}
                  aria-label="Tên hiển thị"
                  className={inputCls}
                />
              </label>
              <label className={labelCls}>
                Mật khẩu mới
                <span className="flex items-center gap-[var(--space-2)]">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="new-password"
                    aria-label="Mật khẩu mới"
                    className={`${inputCls} flex-1`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                    className="grid size-10 shrink-0 place-items-center rounded-[var(--radius-md)] text-[var(--icon-color)] hover:bg-[var(--bg-hover)]"
                  >
                    <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]" fill="none" stroke="currentColor" strokeWidth="1.75">
                      <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z" /><circle cx="12" cy="12" r="3" />
                      {showPassword ? <path d="M4 4l16 16" /> : null}
                    </svg>
                  </button>
                </span>
              </label>
              <label className={labelCls}>
                Nhập lại mật khẩu
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  autoComplete="new-password"
                  aria-label="Nhập lại mật khẩu"
                  className={inputCls}
                />
              </label>
              <Button type="submit" disabled={busy !== null || password === '' || confirm === ''}>
                {busy === 'password' ? 'Đang chấp nhận…' : 'Đặt mật khẩu và tham gia'}
              </Button>
              <p className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
                Đã có tài khoản bằng email này? Mật khẩu cũ vẫn giữ nguyên — hãy đăng nhập bằng mật khẩu cũ sau khi chấp nhận.
              </p>
            </form>
          </>
        )}

        {done !== null && (
          <div className="flex flex-col gap-[var(--space-3)]">
            <p role="status" className="flex items-start gap-[var(--space-2)] rounded-[var(--radius-md)] bg-[var(--status-success-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-success)]">
              <svg aria-hidden viewBox="0 0 24 24" className="mt-0.5 size-[var(--icon-sm)] shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m4 12.5 5 5L20 6.5" />
              </svg>
              Đã chấp nhận lời mời
              {done.role ? <> với vai trò <strong>{ROLE_LABELS[done.role]}</strong></> : null}.{' '}
              {done.signedIn
                ? 'Bạn đã được đăng nhập.'
                : 'Đăng nhập bằng đúng email đã được mời (mật khẩu cũ nếu đã có tài khoản) để bắt đầu.'}
            </p>
            <Button type="button" onClick={() => go(done.redirectTo ?? '/')}>Tiếp tục</Button>
          </div>
        )}
      </div>
    </main>
  );
}
