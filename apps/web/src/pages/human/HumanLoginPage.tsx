/**
 * Human sign-in (M9 Slice 4): email+password and Google are equal
 * methods; forgot-password renders only when the server capability
 * says mail is enabled. Errors never reveal whether an email
 * exists. The kv_/kr_ token form is a collapsible transition
 * fallback, shown only while the server kill switch is on.
 */
import { useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input, PasswordInput } from '@/components/ui/input';
import {
  AuthCard, GoogleButton, authErrorCls, authLabelCls, authNoteCls,
} from '@/components/human/auth-card';
import { ApiError } from '@/lib/api';
import { useHumanAuth } from '@/lib/human-auth';
import type { IdentityCapabilitiesDto } from '@/lib/human-session-api';
import { TwoFactorCodeForm } from './StepUpGatePage';

export function HumanLoginPage({
  capabilities,
  tokenFallback,
  navigate = (url: string) => window.location.assign(url),
}: {
  capabilities: IdentityCapabilitiesDto;
  /** Transition token form (kv_/kr_), rendered when fallback is on. */
  tokenFallback?: ReactNode;
  navigate?: (url: string) => void;
}) {
  const { api, refresh } = useHumanAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get('error')
      ? 'Đăng nhập Google không thành công. Chỉ tài khoản được mời mới đăng nhập được — hãy dùng đúng email đã được mời.'
      : null;
  });
  const [busy, setBusy] = useState<'password' | 'google' | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [twoFactor, setTwoFactor] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy('password');
    setError(null);
    try {
      const result = await api.signInEmail(email, password);
      if (result.twoFactorRequired) {
        setTwoFactor(true);
        return;
      }
      await refresh();
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 429
          ? 'Quá nhiều lần thử. Hãy chờ một phút rồi thử lại.'
          : err instanceof ApiError && err.status === 0
            ? 'Không kết nối được máy chủ. Kiểm tra mạng rồi thử lại.'
            : 'Email hoặc mật khẩu không đúng.',
      );
    } finally {
      setBusy(null);
    }
  }

  async function google() {
    setBusy('google');
    setError(null);
    try {
      navigate(await api.googleSignInUrl('/'));
    } catch {
      setError('Không bắt đầu được đăng nhập Google. Thử lại sau.');
      setBusy(null);
    }
  }

  if (twoFactor) {
    return (
      <AuthCard
        title="Xác nhận hai lớp"
        subtitle="Nhập mã từ ứng dụng xác thực để hoàn tất đăng nhập."
      >
        <TwoFactorCodeForm
          onSubmit={async (code, method) => {
            await api.verifySignInCode(code, method);
            await refresh();
          }}
        />
        <Button
          type="button"
          variant="ghost"
          onClick={() => setTwoFactor(false)}
        >
          Quay lại đăng nhập
        </Button>
      </AuthCard>
    );
  }

  if (!capabilities.identityEnabled) {
    return (
      <AuthCard title="KANSO Relay" subtitle="Đăng nhập bằng mã xem tạm hoặc mã quản trị.">
        {tokenFallback}
      </AuthCard>
    );
  }

  return (
    <AuthCard
      title="KANSO Relay"
      subtitle="Đăng nhập để tham gia và giám sát các agent."
    >
      {capabilities.googleAvailable && (
        <>
          <GoogleButton busy={busy === 'google'} onClick={() => void google()} />
          <div
            aria-hidden
            className="flex items-center gap-[var(--space-3)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]"
          >
            <span className="h-px flex-1 bg-[var(--border-default)]" />
            hoặc bằng email
            <span className="h-px flex-1 bg-[var(--border-default)]" />
          </div>
        </>
      )}
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-[var(--space-3)]">
        <label className={authLabelCls}>
          Email
          <Input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
            aria-label="Email"
            required
          />
        </label>
        <label className={authLabelCls}>
          Mật khẩu
          <PasswordInput
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            aria-label="Mật khẩu"
            required
          />
        </label>
        {error && <p role="alert" className={authErrorCls}>{error}</p>}
        <Button type="submit" disabled={busy !== null || !email || !password}>
          {busy === 'password' ? 'Đang đăng nhập…' : 'Đăng nhập'}
        </Button>
      </form>
      {capabilities.mailEnabled ? (
        <a
          href="/forgot-password"
          className="text-center text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--action-primary)] underline-offset-4 hover:underline"
        >
          Quên mật khẩu?
        </a>
      ) : (
        <p className={`text-center ${authNoteCls}`}>
          Quên mật khẩu? Liên hệ Chủ sở hữu để được đặt lại.
        </p>
      )}
      <p className={`text-center ${authNoteCls}`}>
        Chỉ người được mời mới có tài khoản.
      </p>
      {capabilities.viewerFallbackEnabled && tokenFallback && (
        <div className="border-t border-[var(--border-default)] pt-[var(--space-3)]">
          <button
            type="button"
            aria-expanded={showToken}
            onClick={() => setShowToken((v) => !v)}
            className="min-h-11 w-full text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            Đăng nhập bằng mã xem tạm (chuyển tiếp)
          </button>
          {showToken && <div className="mt-[var(--space-3)]">{tokenFallback}</div>}
        </div>
      )}
    </AuthCard>
  );
}
