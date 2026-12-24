/**
 * Forgot / reset password (M9 Slice 4). The forgot response is
 * generic (never reveals whether the email exists); the reset
 * token arrives in the URL fragment, is stripped from history,
 * and is sent only in the request body. After a reset the server
 * revokes old sessions — the user signs in again.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input, PasswordInput } from '@/components/ui/input';
import {
  AuthCard, authErrorCls, authLabelCls, authNoteCls,
} from '@/components/human/auth-card';
import { ApiError } from '@/lib/api';
import { humanSessionApi, resetTokenFromLocation } from '@/lib/human-session-api';

export function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await humanSessionApi().requestPasswordReset(email);
      setSent(true);
    } catch (err) {
      // 404 = mail disabled server-side; anything else generic.
      setError(
        err instanceof ApiError && err.status === 404
          ? 'Đặt lại mật khẩu qua email đang tắt. Hãy liên hệ Chủ sở hữu.'
          : err instanceof ApiError && err.status === 429
            ? 'Quá nhiều lần thử. Hãy chờ một phút rồi thử lại.'
            : 'Không gửi được yêu cầu. Thử lại sau.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Quên mật khẩu" subtitle="Nhập email tài khoản để nhận liên kết đặt lại mật khẩu.">
      {sent ? (
        <p role="status" className={authNoteCls}>
          Nếu email có tài khoản, liên kết đặt lại mật khẩu đã được gửi.
          Hãy kiểm tra hộp thư (kể cả thư rác).
        </p>
      ) : (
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
          {error && <p role="alert" className={authErrorCls}>{error}</p>}
          <Button type="submit" disabled={busy || !email}>
            {busy ? 'Đang gửi…' : 'Gửi liên kết đặt lại'}
          </Button>
        </form>
      )}
      <a href="/" className="text-center text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--action-primary)] underline-offset-4 hover:underline">
        Về trang đăng nhập
      </a>
    </AuthCard>
  );
}

export function ResetPasswordPage({
  navigate = (url: string) => window.location.assign(url),
}: {
  navigate?: (url: string) => void;
}) {
  const [token] = useState(() => resetTokenFromLocation());
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(
    token ? null : 'Liên kết đặt lại mật khẩu thiếu mã xác nhận — hãy xin liên kết mới.',
  );

  useEffect(() => {
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!token) return;
    if (password.length < 8) {
      setError('Mật khẩu cần ít nhất 8 ký tự.');
      return;
    }
    if (password !== confirm) {
      setError('Hai lần nhập mật khẩu chưa khớp.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await humanSessionApi().resetPassword(token, password);
      setDone(true);
    } catch (err) {
      setError(
        err instanceof ApiError && [400, 404, 410].includes(err.status)
          ? 'Liên kết đã hết hạn hoặc đã được dùng. Hãy xin liên kết mới.'
          : 'Không đặt lại được mật khẩu. Thử lại sau.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Đặt mật khẩu mới">
      {done ? (
        <>
          <p role="status" className={authNoteCls}>
            Đã đặt mật khẩu mới. Các phiên đăng nhập cũ đã bị thu hồi —
            hãy đăng nhập lại.
          </p>
          <Button type="button" onClick={() => navigate('/')}>
            Đăng nhập
          </Button>
        </>
      ) : (
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-[var(--space-3)]">
          <label className={authLabelCls}>
            Mật khẩu mới
            <PasswordInput
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              aria-label="Mật khẩu mới"
              required
            />
          </label>
          <label className={authLabelCls}>
            Nhập lại mật khẩu
            <PasswordInput
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              aria-label="Nhập lại mật khẩu"
              required
            />
          </label>
          {error && <p role="alert" className={authErrorCls}>{error}</p>}
          <Button type="submit" disabled={busy || !token || !password || !confirm}>
            {busy ? 'Đang đặt lại…' : 'Đặt mật khẩu mới'}
          </Button>
          <a href="/forgot-password" className="text-center text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--action-primary)] underline-offset-4 hover:underline">
            Xin liên kết mới
          </a>
        </form>
      )}
    </AuthCard>
  );
}
