/**
 * Soft-lock overlay (ADR-0028): after 60 minutes without genuine
 * activity the workspace stays mounted underneath — screen,
 * thread selection and form context preserved — but content is
 * covered (opaque + blur) and removed from assistive tech and
 * keyboard reach by the workspace wrapper. The code box is in
 * place; a correct code uncovers the same screen, a wrong code
 * keeps everything. Escape never dismisses the lock; sign-out
 * stays available.
 */
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { TwoFactorCodeForm, type TotpMethod } from './StepUpGatePage';

export function SessionLockOverlay({
  onUnlock,
  onSignOut,
}: {
  onUnlock: (code: string, method: TotpMethod) => Promise<boolean>;
  onSignOut: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Focus the code input so keyboard/screen-reader users land
    // on the only actionable control.
    boxRef.current
      ?.querySelector<HTMLInputElement>('input')?.focus();
  }, []);

  async function submit(code: string, method: TotpMethod) {
    const ok = await onUnlock(code, method);
    if (!ok) {
      setError('Mã chưa đúng hoặc đã hết hạn. Thử lại.');
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Phiên đã khóa mềm"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--bg-app)]/80 p-[var(--space-4)] backdrop-blur-md"
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.preventDefault();
      }}
    >
      <div
        ref={boxRef}
        className="w-full max-w-sm rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-6)] shadow-[var(--shadow-lg)]"
      >
        <h2 className="text-[length:var(--text-title3)] leading-[var(--leading-title3)] font-semibold text-[var(--text-primary)]">
          Phiên đã khóa mềm
        </h2>
        <p className="mt-[var(--space-2)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
          Bạn không hoạt động trong 60 phút nên nội dung được che lại.
          Nhập mã xác thực hai lớp để mở khóa và tiếp tục đúng màn hình
          đang mở.
        </p>
        <div className="mt-[var(--space-4)]">
          <TwoFactorCodeForm
            submitLabel="Mở khóa"
            onSubmit={submit}
          />
        </div>
        {error && (
          <p role="alert" className="mt-[var(--space-3)] text-[var(--status-error)]">
            {error}
          </p>
        )}
        <Button
          type="button"
          variant="outline"
          className="mt-[var(--space-4)] w-full"
          onClick={onSignOut}
        >
          Đăng xuất
        </Button>
      </div>
    </div>
  );
}
