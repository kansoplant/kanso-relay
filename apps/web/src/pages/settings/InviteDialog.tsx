import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccessibleDialog } from '@/components/AccessibleDialog';
import { Button } from '@/components/ui/button';
import { Input, Radio } from '@/components/ui/input';
import {
  ROLE_DESCRIPTIONS, ROLE_LABELS,
  type IdentityApi, type InviteRole, type ThreadOption,
} from '@/lib/identity-api';
import { GRANT_EXPIRY_OPTIONS, ThreadPicker, grantExpiryIso } from './ThreadPicker';
import type { StepUpCoordinator } from './use-step-up-coordinator';

export interface InviteDialogProps {
  open: boolean;
  /** Admin role is offered only when the caller is the Owner. */
  canInviteAdmin: boolean;
  /** Pre-assigned grants are Owner-only until ADR-0023. */
  canPreassignGrants?: boolean;
  api?: IdentityApi;
  /**
   * Shared Members step-up coordinator (MembersPage renders its
   * StepUpDialog); forwarded to the thread picker.
   */
  stepUp: StepUpCoordinator;
  initialEmail?: string;
  initialRole?: InviteRole;
  onClose: () => void;
  onInvite: (email: string, role: InviteRole,
    threadIds: string[], grantExpiresAt?: string) => Promise<boolean>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Invite-by-email dialog (Slice 2 + Slice 3 picker): email, preset
 * role, optional pre-assigned view grants. Monitor requires at
 * least one thread (Owner chốt); Admin cannot invite Monitor
 * because grants are Owner-only until ADR-0023.
 */
export function InviteDialog({
  open, canInviteAdmin, canPreassignGrants = false, api, stepUp,
  initialEmail = '', initialRole = 'participant', onClose, onInvite,
}: InviteDialogProps) {
  const [email, setEmail] = useState(initialEmail);
  const [role, setRole] = useState<InviteRole>(initialRole);
  const [selected, setSelected] = useState<Map<string, ThreadOption>>(new Map());
  const [expiryDays, setExpiryDays] = useState('90');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  const roles: InviteRole[] = canInviteAdmin
    ? ['participant', 'monitor', 'admin']
    : ['participant', 'monitor'];

  useEffect(() => {
    if (open) {
      setEmail(initialEmail);
      setRole(initialRole);
      setSelected(new Map());
      setError(null);
    }
  }, [open, initialEmail, initialRole]);

  const close = () => { if (!busy) onClose(); };
  const monitorBlocked = role === 'monitor' && !canPreassignGrants;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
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
    if (monitorBlocked) {
      setError('Chỉ Owner mới mời được Monitor kèm quyền xem hội thoại.');
      return;
    }
    if (role === 'monitor' && selected.size === 0) {
      setError('Monitor cần chọn ít nhất một hội thoại được xem.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const ok = await onInvite(trimmed, role, [...selected.keys()],
        selected.size > 0 ? grantExpiryIso(expiryDays) : undefined);
      if (ok) onClose();
      else setError('Không gửi được lời mời. Kiểm tra lại rồi thử lại.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AccessibleDialog
      open={open} size="lg"
      title="Mời thành viên"
      description="Lời mời gửi tới đúng địa chỉ email này, có hiệu lực 7 ngày và chỉ dùng một lần."
      onClose={close}
      initialFocusRef={emailRef}
    >
      <form onSubmit={submit} noValidate className="flex flex-col gap-[var(--space-4)]">
        <label className="flex flex-col gap-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]">
          Email
          <Input
            ref={emailRef} type="email" value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="ten@congty.com" autoComplete="email"
            aria-label="Email người được mời"
            aria-invalid={error ? true : undefined}
          />
        </label>
        <fieldset className="flex flex-col gap-[var(--space-2)]">
          <legend className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]">
            Vai trò
          </legend>
          {roles.map((value) => {
            const disabled = value === 'monitor' && !canPreassignGrants;
            return (
              <label key={value}
                className={`flex min-h-11 items-start gap-[var(--space-3)] rounded-[var(--radius-md)] border p-[var(--space-3)] ${
                  disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'} ${
                  role === value
                    ? 'border-[var(--border-focus)] bg-[var(--bg-selected)]'
                    : 'border-[var(--border-default)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
                }`}>
                <Radio name="invite-role" value={value} disabled={disabled}
                  checked={role === value} onChange={() => setRole(value)} />
                <span className="min-w-0">
                  <span className="block text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--text-primary)]">
                    {ROLE_LABELS[value]}
                  </span>
                  <span className="block text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">
                    {ROLE_DESCRIPTIONS[value]}
                    {disabled ? ' Chỉ Owner mời được kèm quyền xem.' : ''}
                  </span>
                </span>
              </label>
            );
          })}
          {!canInviteAdmin && (
            <p className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
              Vai trò Admin và quyền xem từng hội thoại chỉ Owner mới cấp được.
            </p>
          )}
        </fieldset>
        {canPreassignGrants && api?.listGrantThreads && role !== 'admin' && (
          <>
            <ThreadPicker api={api} stepUp={stepUp} selected={selected} onChange={setSelected}
              required={role === 'monitor'} />
            {selected.size > 0 && (
              <label className="flex flex-col gap-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]">
                Hạn quyền xem
                <select value={expiryDays}
                  onChange={(e) => setExpiryDays(e.target.value)}
                  aria-label="Hạn quyền xem"
                  className="min-h-[var(--touch-target-min)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-3)] text-[var(--text-primary)]">
                  {GRANT_EXPIRY_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="rounded-[var(--radius-md)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-[var(--space-2)]">
          <Button type="button" variant="outline" onClick={close} disabled={busy}>
            Huỷ
          </Button>
          <Button type="submit"
            disabled={busy || email.trim() === '' || monitorBlocked ||
              (role === 'monitor' && selected.size === 0)}>
            {busy ? 'Đang gửi…' : 'Gửi lời mời'}
          </Button>
        </div>
      </form>
    </AccessibleDialog>
  );
}
