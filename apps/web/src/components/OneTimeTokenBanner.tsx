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
      className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm"
    >
      <p className="font-semibold text-amber-900">
        Save this token now — you will only see it once.
      </p>
      <p className="mt-1 text-amber-800">
        {rotatedFromTokenId
          ? 'The previous token has been revoked. The new token below is shown once; it will never be displayed again.'
          : 'This plaintext token is shown once. Store it in a safe place now; the dashboard can only show its prefix afterwards.'}
      </p>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center">
        <code className="min-w-0 flex-1 break-all rounded border border-amber-200 bg-white px-2 py-2 font-mono text-xs text-neutral-900">
          {token}
        </code>
        <div className="flex shrink-0 gap-2">
          <Button variant="outline" size="sm" onClick={copy}>
            {copied ? 'Copied' : 'Copy token'}
          </Button>
          <Button size="sm" onClick={onDismiss}>
            I saved it — hide token
          </Button>
        </div>
      </div>
      <p className="mt-2 text-xs text-amber-700">
        Prefix {tokenPrefix} · scope {scope}
      </p>
    </div>
  );
}
