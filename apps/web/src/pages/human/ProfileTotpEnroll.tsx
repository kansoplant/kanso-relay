/**
 * TOTP enrollment form inside the profile (Settings S4) for
 * accounts without a verified factor yet: secret for manual
 * entry (never an external QR service) + 6-digit confirmation.
 * Privileged re-enrollment after disable uses the gate page.
 */
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import type { TotpEnrollment } from '@/lib/human-session-api';

const bodyCls =
  'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]';

export function ProfileTotpEnroll({
  enrollment, busy, onConfirm,
}: {
  enrollment: TotpEnrollment;
  busy: boolean;
  onConfirm: (code: string) => Promise<void>;
}) {
  const [code, setCode] = useState('');
  let secret = '';
  try {
    secret = new URL(enrollment.totpURI).searchParams.get('secret') ?? '';
  } catch {
    secret = '';
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    await onConfirm(code.trim());
  }
  return (
    <div className="mt-[var(--space-3)] flex flex-col gap-[var(--space-3)]">
      <p className={bodyCls}>
        Thêm tài khoản vào ứng dụng xác thực bằng khóa dưới đây,
        rồi nhập mã 6 số để xác nhận.
      </p>
      <p
        aria-label="Khóa thiết lập TOTP"
        className="break-all rounded-[var(--radius-md)] bg-[var(--bg-subtle)] p-[var(--space-3)] font-mono text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]"
      >
        {secret.replace(/(.{4})/g, '$1 ').trim()}
      </p>
      <a
        href={enrollment.totpURI}
        className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--action-primary)] underline-offset-4 hover:underline"
      >
        Mở trong ứng dụng xác thực
      </a>
      <form
        onSubmit={(e) => void submit(e)}
        className="flex flex-col gap-[var(--space-3)]"
      >
        <FormField label="Mã xác thực 6 số" required>
          {(field) => (
            <Input
              {...field}
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              aria-label="Mã xác thực hai lớp"
              placeholder="123456"
            />
          )}
        </FormField>
        <Button
          type="submit"
          disabled={busy || code.trim().length < 6}
          className="self-start"
        >
          {busy ? 'Đang xác nhận…' : 'Xác nhận mã'}
        </Button>
      </form>
    </div>
  );
}
