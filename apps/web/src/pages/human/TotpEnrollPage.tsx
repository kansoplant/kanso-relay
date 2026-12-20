/**
 * TOTP enrollment + step-up gate + blocked account (M9 Slice 4).
 * Enrollment: enable → secret (manual entry / authenticator link;
 * never sent to an external QR service) → confirm code → backup
 * codes shown exactly once, must confirm saved → step-up proof.
 * Privileged roles cannot enter the shell before this completes.
 */
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox, Input, PasswordInput } from '@/components/ui/input';
import {
  AuthCard, authErrorCls, authLabelCls, authNoteCls,
} from '@/components/human/auth-card';
import { ApiError } from '@/lib/api';
import { useHumanAuth } from '@/lib/human-auth';
import type { TotpEnrollment } from '@/lib/human-session-api';

function secretFromUri(uri: string): string {
  try {
    return new URL(uri).searchParams.get('secret') ?? '';
  } catch {
    return '';
  }
}

function grouped(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

export function TotpEnrollPage() {
  const { api, refresh, signOut } = useHumanAuth();
  const [password, setPassword] = useState('');
  const [needsPassword, setNeedsPassword] = useState(false);
  const [enrollment, setEnrollment] = useState<TotpEnrollment | null>(null);
  const [code, setCode] = useState('');
  const [savedCodes, setSavedCodes] = useState(false);
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setEnrollment(await api.enableTotp(password || undefined));
    } catch (err) {
      if (err instanceof ApiError && [400, 401, 403].includes(err.status)
        && !needsPassword) {
        setNeedsPassword(true);
        setError('Nhập mật khẩu tài khoản để bắt đầu thiết lập hai lớp.');
      } else {
        setError('Không bắt đầu được thiết lập hai lớp. Kiểm tra mật khẩu rồi thử lại.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function confirm(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.stepUp(code.trim(), 'totp');
      setVerified(true);
    } catch {
      setError('Mã xác thực không đúng hoặc đã hết hạn.');
    } finally {
      setBusy(false);
    }
  }

  const secret = enrollment ? secretFromUri(enrollment.totpURI) : '';

  return (
    <AuthCard
      title="Thiết lập xác thực hai lớp"
      subtitle="Vai trò quản trị bắt buộc dùng mã xác thực (TOTP) cho mọi phiên đăng nhập, kể cả Google."
    >
      {!enrollment && (
        <form onSubmit={(e) => void start(e)} className="flex flex-col gap-[var(--space-3)]">
          {needsPassword && (
            <label className={authLabelCls}>
              Mật khẩu tài khoản
              <PasswordInput
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                aria-label="Mật khẩu tài khoản"
                required
              />
            </label>
          )}
          {error && <p role="alert" className={authErrorCls}>{error}</p>}
          <Button type="submit" disabled={busy || (needsPassword && !password)}>
            {busy ? 'Đang tạo mã…' : 'Bắt đầu thiết lập'}
          </Button>
        </form>
      )}
      {enrollment && !verified && (
        <>
          <p className={authNoteCls}>
            Thêm tài khoản vào ứng dụng xác thực bằng khóa dưới đây
            (hoặc mở liên kết trên điện thoại), rồi nhập mã 6 số để xác nhận.
          </p>
          <p
            aria-label="Khóa thiết lập TOTP"
            className="break-all rounded-[var(--radius-md)] bg-[var(--bg-subtle)] p-[var(--space-3)] font-mono text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]"
          >
            {grouped(secret)}
          </p>
          <a
            href={enrollment.totpURI}
            className="text-center text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--action-primary)] underline-offset-4 hover:underline"
          >
            Mở trong ứng dụng xác thực
          </a>
          <form onSubmit={(e) => void confirm(e)} className="flex flex-col gap-[var(--space-3)]">
            <label className={authLabelCls}>
              Mã xác thực 6 số
              <Input
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                aria-label="Mã xác thực hai lớp"
                placeholder="123456"
                required
              />
            </label>
            {error && <p role="alert" className={authErrorCls}>{error}</p>}
            <Button type="submit" disabled={busy || code.trim().length < 6}>
              {busy ? 'Đang xác nhận…' : 'Xác nhận mã'}
            </Button>
          </form>
        </>
      )}
      {enrollment && verified && (
        <>
          <p role="status" className={authNoteCls}>
            Đã bật xác thực hai lớp. Lưu các mã dự phòng dưới đây ở nơi
            an toàn ngoài thiết bị — chúng chỉ hiện một lần và mỗi mã
            dùng được một lần khi mất thiết bị.
          </p>
          <ul
            aria-label="Mã dự phòng"
            className="grid grid-cols-2 gap-[var(--space-2)] rounded-[var(--radius-md)] bg-[var(--bg-subtle)] p-[var(--space-3)] font-mono text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]"
          >
            {enrollment.backupCodes.map((backup) => (
              <li key={backup}>{backup}</li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-[var(--space-2)]">
            <Button
              type="button"
              variant="outline"
              onClick={() => void navigator.clipboard?.writeText(
                enrollment.backupCodes.join('\n'))}
            >
              Sao chép mã dự phòng
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                const blob = new Blob(
                  [enrollment.backupCodes.join('\n')],
                  { type: 'text/plain' });
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.href = url;
                link.download = 'kanso-relay-backup-codes.txt';
                link.click();
                URL.revokeObjectURL(url);
              }}
            >
              Tải xuống
            </Button>
          </div>
          <label className="flex min-h-11 items-center gap-[var(--space-2)] text-[var(--text-primary)]">
            <Checkbox
              checked={savedCodes}
              onChange={(e) => setSavedCodes(e.target.checked)}
              aria-label="Đã lưu mã dự phòng"
            />
            Tôi đã lưu mã dự phòng
          </label>
          <Button
            type="button"
            disabled={!savedCodes}
            onClick={() => void refresh()}
          >
            Vào KANSO Relay
          </Button>
        </>
      )}
      <Button type="button" variant="ghost" onClick={() => void signOut()}>
        Đăng xuất
      </Button>
    </AuthCard>
  );
}

