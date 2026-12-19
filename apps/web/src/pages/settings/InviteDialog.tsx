import { useRef, useState, type FormEvent } from 'react';
import { AccessibleDialog } from '@/components/AccessibleDialog';
import { Button } from '@/components/ui/button';
import { ROLE_DESCRIPTIONS, ROLE_LABELS, type InviteRole } from '@/lib/identity-api';

export interface InviteDialogProps {
  open: boolean;
  /** Admin role is offered only when the caller is the Owner. */
  canInviteAdmin: boolean;
  onClose: () => void;
  onInvite: (email: string, role: InviteRole) => Promise<boolean>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Invite-by-email dialog (M9 Slice 2): email + preset role, nothing else. */
export function InviteDialog({ open, canInviteAdmin, onClose, onInvite }: InviteDialogProps) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<InviteRole>('participant');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  const roles: InviteRole[] = canInviteAdmin
    ? ['participant', 'monitor', 'admin']
    : ['participant', 'monitor'];

  const close = () => {
    if (busy) return;
    setEmail('');
    setRole('participant');
    setError(null);
    onClose();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = email.trim().toLowerCase();
    if (!EMAIL_RE.test(trimmed)) {
      setError('Nhập địa chỉ email hợp lệ.');
      emailRef.current?.focus();
      return;
    }
    if (role === 'admin' && !canInviteAdmin) {
      setError('Chỉ Owner mới mời được vai trò Admin.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const ok = await onInvite(trimmed, role);
      if (ok) {
        setEmail('');
        setRole('participant');
        onClose();
      } else {
        setError('Không gửi được lời mời. Kiểm tra lại rồi thử lại.');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <AccessibleDialog
      open={open}
      title="Mời thành viên"
      description="Lời mời gửi tới đúng địa chỉ email này, có hiệu lực 7 ngày và chỉ dùng một lần."
      onClose={close}
      initialFocusRef={emailRef}
    >
      <form onSubmit={submit} noValidate className="flex flex-col gap-[var(--space-4)]">
        <label className="flex flex-col gap-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]">
          Email
          <input
            ref={emailRef}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="ten@congty.com"
            autoComplete="email"
            aria-label="Email người được mời"
            aria-invalid={error ? true : undefined}
            className="min-h-[var(--touch-target-min)] w-full min-w-0 rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-3)] font-normal text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)] focus:ring-2 focus:ring-[var(--primary-200)]"
          />
        </label>
        <fieldset className="flex flex-col gap-[var(--space-2)]">
          <legend className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]">
            Vai trò
          </legend>
          {roles.map((value) => (
            <label
              key={value}
              className={`flex cursor-pointer items-start gap-[var(--space-3)] rounded-[var(--radius-md)] border p-[var(--space-3)] ${
                role === value
                  ? 'border-[var(--border-focus)] bg-[var(--bg-selected)]'
                  : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              <input
                type="radio"
                name="invite-role"
                value={value}
                checked={role === value}
                onChange={() => setRole(value)}
                className="mt-1 shrink-0 accent-[var(--action-primary)]"
              />
              <span className="min-w-0">
                <span className="block text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--text-primary)]">
                  {ROLE_LABELS[value]}
                </span>
                <span className="block text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">
                  {ROLE_DESCRIPTIONS[value]}
                </span>
              </span>
            </label>
          ))}
          {!canInviteAdmin && (
            <p className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
              Vai trò Admin chỉ Owner mới mời được.
            </p>
          )}
        </fieldset>
        {error && (
          <p role="alert" className="rounded-[var(--radius-md)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-[var(--space-2)]">
          <Button type="button" variant="outline" onClick={close} disabled={busy}>
            Huỷ
          </Button>
          <Button type="submit" disabled={busy || email.trim() === ''}>
            {busy ? 'Đang gửi…' : 'Gửi lời mời'}
          </Button>
        </div>
      </form>
    </AccessibleDialog>
  );
}
