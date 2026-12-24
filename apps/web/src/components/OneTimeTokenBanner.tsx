import { useState } from 'react';
import { Button } from '@/components/ui/button';

export interface OneTimeTokenBannerProps {
  /** Plaintext token, shown exactly once. The parent must clear it from state on dismiss. */
  token: string;
  tokenPrefix: string;
  scope: string;
  rotatedFromTokenId?: string | null;
  onDismiss: () => void;
}

/**
 * One-time token display (rest.md §5.4): the plaintext token appears
 * exactly once after issue/rotate. It is never persisted (no
 * localStorage/sessionStorage write here) and is removed from React
 * state as soon as the operator confirms they saved it.
 * Presentation (visual S2): primary-container banner radius 8
 * p16 with copy, shared by Settings agents and legacy token pages.
 */
export function OneTimeTokenBanner({
  token,
  tokenPrefix,
  scope,
  rotatedFromTokenId,
  onDismiss,
}: OneTimeTokenBannerProps) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(token);
    } catch {
      // Clipboard unavailable (non-secure context, jsdom): fall back to
      // a selectable textarea so the operator can still copy by hand.
      const area = document.createElement('textarea');
      area.value = token;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
    }
    setCopied(true);
  };

  return (
    <div
      role="alert"
      className="rounded-[var(--radius-sm)] bg-[var(--primary-100)] p-[var(--space-4)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--primary-900)]"
    >
      <p className="font-semibold">
        Mã mới chỉ hiển thị một lần — hãy sao chép và lưu ngay.
      </p>
      <p className="mt-1">
        {rotatedFromTokenId
          ? 'Mã cũ đã bị thu hồi. Mã mới bên dưới sẽ không hiện lại được; mất mã thì phải xoay mã khác.'
          : 'Sau khi đóng, hệ thống chỉ còn hiện tiền tố mã. Mất mã thì phải cấp hoặc xoay mã khác.'}
      </p>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
        <code className="min-w-0 flex-1 break-all rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-3)] py-[var(--space-2)] font-mono text-[length:var(--text-mono-sm)] leading-[var(--leading-mono-sm)] text-[var(--text-primary)]">
          {token}
        </code>
        <div className="flex shrink-0 gap-2">
          <Button variant="outline" size="sm" onClick={copy}>
            {copied ? 'Đã sao chép' : 'Sao chép mã'}
          </Button>
          <Button size="sm" onClick={onDismiss}>
            Đã lưu — ẩn mã
          </Button>
        </div>
      </div>
      <p className="mt-2 text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] text-[var(--text-secondary)]">
        Tiền tố {tokenPrefix} · phạm vi {scope}
      </p>
    </div>
  );
}
