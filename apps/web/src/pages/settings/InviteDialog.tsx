import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Select } from '@/components/ui/select';
import { AccessibleDialog } from '@/components/AccessibleDialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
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
const labelCls =
  'text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)]';
const hintCls =
  'text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]';

/**
 * Invite-by-email dialog (visual S2, plan mục 1): modal max-w512
 * radius 12, header/footer ruled, role as a select, conversation
 * block on canvas with search + checkboxes (ThreadPicker logic
 * and grant expiry kept). Monitor requires at least one thread
 * (Owner chốt); Admin cannot invite Monitor because grants are
 * Owner-only until ADR-0023.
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
      setError('Chỉ Chủ sở hữu mới mời được vai trò Quản trị.');
      return;
    }
    if (monitorBlocked) {
      setError('Chỉ Chủ sở hữu mới mời được vai trò Chỉ xem kèm quyền xem hội thoại.');
      return;
    }
    if (role === 'monitor' && selected.size === 0) {
      setError('Vai trò Chỉ xem cần chọn ít nhất một hội thoại được xem.');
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
      open={open} size="form" structured
      title="Mời thành viên"
      description="Lời mời gửi tới đúng địa chỉ email này, có hiệu lực 7 ngày và chỉ dùng một lần."
      onClose={close}
      initialFocusRef={emailRef}
    >
      <form onSubmit={submit} noValidate className="flex min-h-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1 flex-col gap-[var(--space-4)] overflow-y-auto p-[var(--space-5)]">
          <label className="flex flex-col gap-[var(--space-1)]">
            <span className={labelCls}>Email người được mời</span>
            <Input
              ref={emailRef} type="email" value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="ten@congty.com" autoComplete="email"
              aria-label="Email người được mời"
              aria-invalid={error ? true : undefined}
            />
          </label>
          <label className="flex flex-col gap-[var(--space-1)]">
            <span className={labelCls}>Vai trò</span>
            <Select
              value={role}
              onChange={(e) => setRole(e.target.value as InviteRole)}
              aria-label="Vai trò"
            >
              {roles.map((value) => (
                <option
                  key={value} value={value}
                  disabled={value === 'monitor' && !canPreassignGrants}
                >
                  {ROLE_LABELS[value]}
                  {value === 'monitor' && !canPreassignGrants
                    ? ' (chỉ Chủ sở hữu mời được kèm quyền xem)' : ''}
                </option>
              ))}
            </Select>
            <span className={hintCls}>{ROLE_DESCRIPTIONS[role]}</span>
            {!canInviteAdmin && (
              <span className={hintCls}>
                Vai trò Quản trị và quyền xem từng hội thoại chỉ Chủ sở hữu mới cấp được.
              </span>
            )}
          </label>
          {canPreassignGrants && api?.listGrantThreads && role !== 'admin' && (
            <>
              <ThreadPicker api={api} stepUp={stepUp} selected={selected} onChange={setSelected}
                required={role === 'monitor'} />
              {selected.size > 0 && (
                <label className="flex flex-col gap-[var(--space-1)]">
                  <span className={labelCls}>Hạn quyền xem</span>
                  <Select value={expiryDays}
                    onChange={(e) => setExpiryDays(e.target.value)}
                    aria-label="Hạn quyền xem">
                    {GRANT_EXPIRY_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                </label>
              )}
            </>
          )}
          {error && (
            <p role="alert" className="rounded-[var(--radius-sm)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--status-error)]">
              {error}
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-[var(--space-2)] border-t border-[var(--border-default)] px-[var(--space-5)] py-[var(--space-4)]">
          <Button type="button" variant="outline" onClick={close} disabled={busy}>
            Hủy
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
