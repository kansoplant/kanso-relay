import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type {
  HumanGrant, IdentityApi, Member, ThreadOption,
} from '@/lib/identity-api';
import {
  GRANT_EXPIRY_OPTIONS, ThreadPicker, grantExpiryIso,
} from './ThreadPicker';
import type { StepUpCoordinator } from './use-step-up-coordinator';

const metaCls = 'text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]';

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('vi-VN');
}

export interface MemberGrantsSectionProps {
  api: IdentityApi;
  /**
   * Effective step-up coordinator from MemberDetailDialog (the
   * shared Members one, or the dialog's own standalone one);
   * forwarded to the thread picker.
   */
  stepUp: StepUpCoordinator;
  member: Member;
  grants: HumanGrant[];
  loading: boolean;
  busy: boolean;
  canManageGrants: boolean;
  onRevoke: (grant: HumanGrant) => void;
  run: (fn: () => Promise<void>, done: string) => Promise<boolean>;
  setError: (message: string | null) => void;
}

/** Per-thread view grants of one member + grant form (Slice 3). */
export function MemberGrantsSection({
  api, stepUp, member, grants, loading, busy, canManageGrants,
  onRevoke, run, setError,
}: MemberGrantsSectionProps) {
  const [grantOpen, setGrantOpen] = useState(false);
  const [selected, setSelected] = useState<Map<string, ThreadOption>>(new Map());
  const [reason, setReason] = useState('');
  const [expiryDays, setExpiryDays] = useState('90');
  const locked = member.status === 'locked';
  const activeGrants = grants.filter((g) => g.active);
  const submitGrant = async () => {
    if (!api.createGrant || selected.size === 0) return;
    if (reason.trim().length < 8) {
      setError('Lý do cấp quyền cần ít nhất 8 ký tự.');
      return;
    }
    const ok = await run(async () => {
      for (const thread of selected.values()) {
        await api.createGrant!(member.id, {
          threadId: thread.id, reason: reason.trim(),
          expiresAt: grantExpiryIso(expiryDays),
        });
      }
    }, `Đã cấp quyền xem ${selected.size} hội thoại.`);
    if (ok) { setGrantOpen(false); setSelected(new Map()); setReason(''); }
  };
  return (
<section aria-label="Quyền xem hội thoại" className="flex flex-col gap-[var(--space-2)]">
  <div className="flex flex-wrap items-center justify-between gap-[var(--space-2)]">
    <h3 className="font-semibold text-[var(--text-primary)]">
      Quyền xem hội thoại ({activeGrants.length})
    </h3>
    {canManageGrants && !locked && member.role !== 'owner' && (
      <Button size="sm" variant="outline" disabled={busy}
        onClick={() => setGrantOpen((v) => !v)}>
        Cấp quyền xem
      </Button>
    )}
  </div>
  {loading ? (
    <p role="status" className={metaCls}>Đang tải quyền xem…</p>
  ) : activeGrants.length === 0 ? (
    <p className={metaCls}>Chưa được cấp quyền xem hội thoại nào.</p>
  ) : (
    <ul className="flex flex-col gap-[var(--space-2)]">
      {activeGrants.map((grant) => (
        <li key={grant.id}
          className="flex min-h-11 flex-wrap items-center gap-[var(--space-2)] rounded-[var(--radius-md)] border border-[var(--border-default)] p-[var(--space-3)]">
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-[var(--text-primary)]">
              {grant.threadTitle ?? grant.threadId}
            </span>
            <span className={metaCls}>
              Hết hạn {formatDate(grant.expiresAt)}
              {grant.reason ? ` · ${grant.reason}` : ''}
            </span>
          </span>
          {canManageGrants && (
            <Button size="sm" variant="ghost" disabled={busy}
              aria-label={`Thu hồi quyền xem ${grant.threadTitle ?? ''}`}
              onClick={() => onRevoke(grant)}>
              Thu hồi
            </Button>
          )}
        </li>
      ))}
    </ul>
  )}
  {grantOpen && canManageGrants && (
    <div className="flex flex-col gap-[var(--space-3)] rounded-[var(--radius-md)] border border-[var(--border-default)] p-[var(--space-3)]">
      <ThreadPicker api={api} stepUp={stepUp} selected={selected} onChange={setSelected}
        disabledIds={new Set(activeGrants.map((g) => g.threadId))} />
      <label className="flex flex-col gap-[var(--space-1)] font-medium text-[var(--text-primary)]">
        Lý do cấp quyền
        <Input value={reason} onChange={(e) => setReason(e.target.value)}
          placeholder="Ví dụ: Quan sát vận hành nhóm" aria-label="Lý do cấp quyền" />
      </label>
      <label className="flex flex-col gap-[var(--space-1)] font-medium text-[var(--text-primary)]">
        Hạn quyền xem
        <select value={expiryDays} onChange={(e) => setExpiryDays(e.target.value)}
          aria-label="Hạn quyền xem"
          className="min-h-[var(--touch-target-min)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-3)] text-[var(--text-primary)]">
          {GRANT_EXPIRY_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap justify-end gap-[var(--space-2)]">
        <Button variant="outline" disabled={busy}
          onClick={() => setGrantOpen(false)}>Huỷ</Button>
        <Button disabled={busy || selected.size === 0}
          onClick={() => void submitGrant()}>
          {busy ? 'Đang cấp…' : 'Cấp quyền'}
        </Button>
      </div>
    </div>
  )}
</section>

  );
}
