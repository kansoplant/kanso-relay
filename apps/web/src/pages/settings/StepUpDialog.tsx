import { useRef, useState, type FormEvent } from 'react';
import { AccessibleDialog } from '@/components/AccessibleDialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** TOTP step-up prompt; on success the pending action retries once. */
export function StepUpDialog({ open, onClose, onSubmit }: {
  open: boolean;
  onClose: () => void;
  onSubmit: (code: string) => Promise<boolean>;
}) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || code.trim().length < 6) return;
    setBusy(true);
    setError(null);
    try {
      const ok = await onSubmit(code.trim());
      if (ok) setCode('');
      else setError('Mã xác thực không đúng hoặc đã hết hạn.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <AccessibleDialog open={open} title="Xác nhận lại danh tính"
      description="Nhập mã từ ứng dụng xác thực hai lớp để tiếp tục thao tác quản trị."
      onClose={onClose} initialFocusRef={inputRef}>
      <form onSubmit={submit} className="flex flex-col gap-[var(--space-4)]">
        <label className="flex flex-col gap-[var(--space-1)] font-medium text-[var(--text-primary)]">
          Mã xác thực
          <Input ref={inputRef} inputMode="numeric" autoComplete="one-time-code"
            value={code} onChange={(e) => setCode(e.target.value)}
            aria-label="Mã xác thực hai lớp" placeholder="123456" />
        </label>
        {error && <p role="alert" className="text-[var(--status-error)]">{error}</p>}
        <div className="flex flex-wrap justify-end gap-[var(--space-2)]">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Huỷ
          </Button>
          <Button type="submit" disabled={busy || code.trim().length < 6}>
            {busy ? 'Đang xác nhận…' : 'Xác nhận'}
          </Button>
        </div>
      </form>
    </AccessibleDialog>
  );
}
