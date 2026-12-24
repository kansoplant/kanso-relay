/**
 * Gate A page + blocked account (ADR-0028): a privileged session
 * (password or Google) proves Relay TOTP/backup-code once per
 * session before the shell; chat then stays open without a fresh
 * proof. The 60-minute soft lock is the in-place overlay, not
 * this page.
 */
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  AuthCard, authErrorCls, authLabelCls, authNoteCls,
} from '@/components/human/auth-card';
import { useHumanAuth } from '@/lib/human-auth';

export type TotpMethod = 'totp' | 'backup-code';

export function TwoFactorCodeForm({
  onSubmit,
  submitLabel = 'Xác nhận',
}: {
  onSubmit: (code: string, method: TotpMethod) => Promise<void>;
  submitLabel?: string;
}) {
  const [method, setMethod] = useState<'totp' | 'backup-code'>('totp');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit(code.trim(), method);
    } catch {
      setError(method === 'totp'
        ? 'Mã xác thực không đúng hoặc đã hết hạn.'
        : 'Mã dự phòng không đúng hoặc đã được dùng.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-[var(--space-3)]">
        <label className={authLabelCls}>
          {method === 'totp' ? 'Mã xác thực 6 số' : 'Mã dự phòng'}
          <Input
            inputMode={method === 'totp' ? 'numeric' : 'text'}
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            aria-label={method === 'totp' ? 'Mã xác thực hai lớp' : 'Mã dự phòng'}
            placeholder={method === 'totp' ? '123456' : 'xxxx-xxxx'}
            required
          />
        </label>
        {error && <p role="alert" className={authErrorCls}>{error}</p>}
        <Button type="submit" disabled={busy || code.trim().length < 6}>
          {busy ? 'Đang xác nhận…' : submitLabel}
        </Button>
      </form>
      <button
        type="button"
        onClick={() => {
          setMethod(method === 'totp' ? 'backup-code' : 'totp');
          setCode('');
          setError(null);
        }}
        className="min-h-11 text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--action-primary)] underline-offset-4 hover:underline"
      >
        {method === 'totp' ? 'Dùng mã dự phòng' : 'Dùng mã ứng dụng xác thực'}
      </button>
    </>
  );
}

export function StepUpGatePage() {
  const { api, refresh, signOut } = useHumanAuth();
  return (
    <AuthCard
      title="Xác nhận hai lớp"
      subtitle="Nhập mã từ ứng dụng xác thực một lần cho phiên này, kể cả khi đăng nhập bằng Google. Sau đó xem chat không cần nhập lại; chỉ thao tác nhạy cảm mới hỏi mã tại chỗ."
    >
      <TwoFactorCodeForm
        onSubmit={async (code, method) => {
          await api.stepUp(code, method);
          await refresh();
        }}
      />
      <Button type="button" variant="ghost" onClick={() => void signOut()}>
        Đăng xuất
      </Button>
    </AuthCard>
  );
}

export function BlockedAccountPage({ gate }: { gate: string }) {
  const { signOut } = useHumanAuth();
  return (
    <AuthCard title="Chưa vào được KANSO Relay">
      <p role="alert" className={authNoteCls}>
        {gate === 'account_locked'
          ? 'Tài khoản của bạn đang bị khóa. Hãy liên hệ Chủ sở hữu/Quản trị.'
          : 'Tài khoản chưa thuộc tổ chức nào. Hãy liên hệ Chủ sở hữu để được mời.'}
      </p>
      <Button type="button" variant="outline" onClick={() => void signOut()}>
        Đăng xuất
      </Button>
    </AuthCard>
  );
}
