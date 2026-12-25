import { useRef, useState, type FormEvent } from 'react';
import { AccessibleDialog } from '@/components/AccessibleDialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** In-place TOTP prompt (Gate A/B); success retries the action
 * once. Presentation per export (plan mục 3): modal 448 radius
 * 12, title 17/22, centred mono code input with wide tracking.
 * The overlay keeps the shared S0 token for every dialog. */
export function StepUpDialog({ open, onClose, onSubmit }: {
  open: boolean;
  onClose: () => void;
  onSubmit: (code: string, method?: 'totp' | 'backup-code') => Promise<boolean>;
}) {
  const [code, setCode] = useState('');
  const [method, setMethod] = useState<'totp' | 'backup-code'>('totp');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || code.trim().length < 6) return;
    setBusy(true);
    setError(null);
    try {
      const ok = await onSubmit(code.trim(), method);
      if (ok) setCode('');
      else setError(method === 'totp' ? 'Mã xác thực không đúng hoặc đã hết hạn.' : 'Mã dự phòng không đúng hoặc đã được dùng.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <AccessibleDialog open={open} title="Xác nhận lại danh tính"
      description="Nhập mã từ ứng dụng xác thực hai lớp để xác nhận đúng thao tác này. Màn hình và dữ liệu đang nhập được giữ nguyên."
      onClose={onClose} initialFocusRef={inputRef}>
      <form onSubmit={submit} className="flex flex-col gap-[var(--space-4)]">
        <label className="flex flex-col gap-[var(--space-1)] font-medium text-[var(--text-primary)]">
          {method === 'totp' ? 'Mã xác thực' : 'Mã dự phòng'}
          <Input ref={inputRef} inputMode={method === 'totp' ? 'numeric' : 'text'} autoComplete="one-time-code"
            value={code} onChange={(e) => setCode(e.target.value)}
            aria-label={method === 'totp' ? 'Mã xác thực hai lớp' : 'Mã dự phòng'}
            className="text-center font-mono tracking-[0.3em]"
            placeholder={method === 'totp' ? 'Nhập 6 số' : 'xxxx-xxxx'} />
        </label>
        {error && <p role="alert" className="text-[var(--status-error)]">{error}</p>}
        <button type="button"
          onClick={() => { setMethod(method === 'totp' ? 'backup-code' : 'totp'); setCode(''); setError(null); }}
          className="min-h-11 self-start text-[var(--action-primary)] underline-offset-4 hover:underline">
          {method === 'totp' ? 'Dùng mã dự phòng' : 'Dùng mã ứng dụng xác thực'}
        </button>
        <div className="flex flex-wrap justify-end gap-[var(--space-2)]">
          {/* Cancel stays enabled mid-submit: the coordinator
              invalidates the in-flight attempt (Gate B). */}
          <Button type="button" variant="outline" onClick={onClose}>
            Hủy
          </Button>
          <Button type="submit" disabled={busy || code.trim().length < 6}>
            {busy ? 'Đang xác nhận…' : 'Xác nhận'}
          </Button>
        </div>
      </form>
    </AccessibleDialog>
  );
}
