import { useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Avatar } from '@/components/shared/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  ROLE_LABELS,
  type IdentityApi, type Member, type ThreadViewer,
} from '@/lib/identity-api';
import { identityErrorMessage } from '@/lib/member-admin-api';
import { AccessibleDialog } from '@/components/AccessibleDialog';

const metaCls = 'text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]';

function formatDate(iso: string | null | undefined): string {
  if (!iso) return 'không hết hạn';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('vi-VN');
}

/**
 * Info-tab observer list (Monitor): people holding a view grant on
 * this thread, with in-place revoke when the server capability
 * allows. Membership and view grants stay visibly separate.
 */
export function ThreadViewersPanel({
  api, viewers, canManageViewers, loading, error, onChanged, onAdd,
}: {
  api: IdentityApi | null;
  viewers: ThreadViewer[];
  canManageViewers: boolean;
  loading: boolean;
  error: string | null;
  onChanged: () => Promise<void>;
  onAdd: () => void;
}) {
  const [revokeTarget, setRevokeTarget] = useState<ThreadViewer | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  return (
    <section aria-label="Người quan sát" className="flex flex-col gap-[var(--space-2)]">
      <div className="flex flex-wrap items-center justify-between gap-[var(--space-2)]">
        <h3 className="font-semibold text-[var(--text-primary)]">
          Người quan sát · Monitor ({viewers.length})
        </h3>
        {canManageViewers && (
          <Button size="sm" variant="outline" onClick={onAdd}>
            Thêm người quan sát
          </Button>
        )}
      </div>
      <p className={metaCls}>
        Owner xem mọi cuộc agent–agent (có audit). Người quan sát chỉ xem,
        không gửi tin được.
      </p>
      {loading ? (
        <p role="status" className={metaCls}>Đang tải người quan sát…</p>
      ) : error ? (
        <p role="alert" className="text-[var(--status-error)]">{error}</p>
      ) : viewers.length === 0 ? (
        <p className={metaCls}>Chưa có người quan sát nào được cấp quyền.</p>
      ) : (
        <ul className="flex flex-col gap-[var(--space-2)]">
          {viewers.map((viewer) => (
            <li key={viewer.id}
              className="flex min-h-11 flex-wrap items-center gap-[var(--space-2)]">
              <Avatar name={viewer.displayName ?? viewer.email ?? viewer.userId} size="sm" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-[var(--text-primary)]">
                  {viewer.displayName ?? viewer.email ?? viewer.userId}
                </span>
                <span className={metaCls}>
                  {viewer.email ?? ''} · hết hạn {formatDate(viewer.expiresAt)}
                </span>
              </span>
              {viewer.role && <Badge variant="neutral">{ROLE_LABELS[viewer.role]}</Badge>}
              {canManageViewers && (
                <Button size="sm" variant="ghost" disabled={busy}
                  aria-label={`Thu hồi quyền xem của ${viewer.displayName ?? viewer.email ?? ''}`}
                  onClick={() => setRevokeTarget(viewer)}>
                  Thu hồi
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {actionError && <p role="alert" className="text-[var(--status-error)]">{actionError}</p>}
      <ConfirmDialog
        open={revokeTarget !== null}
        title="Thu hồi quyền xem?"
        description={`Thu hồi quyền xem hội thoại này của ${revokeTarget?.displayName ?? revokeTarget?.email ?? ''}?`}
        confirmLabel="Thu hồi quyền"
        onCancel={() => setRevokeTarget(null)}
        onConfirm={async () => {
          if (!revokeTarget || !api?.revokeGrant || busy) return;
          setBusy(true);
          setActionError(null);
          try {
            await api.revokeGrant(revokeTarget.userId, revokeTarget.id, {
              reason: 'Thu hồi quyền xem tại hội thoại',
              acknowledgeLastGrant: true,
            });
            await onChanged();
          } catch (err) {
            setActionError(identityErrorMessage(err));
          } finally {
            setBusy(false);
            setRevokeTarget(null);
          }
        }}
      />
    </section>
  );
}

/**
 * Add-observer dialog (Monitor header people icon): pick an
 * existing member, reason + expiry required, one grant for this
 * thread. Inviting new people stays in Settings > Members.
 */
export function AddObserverDialog({
  api, open, threadId, threadTitle, viewers, onClose, onChanged,
}: {
  api: IdentityApi;
  open: boolean;
  threadId: string;
  threadTitle: string;
  viewers: ThreadViewer[];
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [members, setMembers] = useState<Member[]>([]);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [expiryDays, setExpiryDays] = useState('90');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  if (open && !loaded) {
    setLoaded(true);
    api.listMembers()
      .then((result) => setMembers(result.members))
      .catch((err: unknown) => setError(identityErrorMessage(err)));
  }
  if (!open && loaded) setLoaded(false);

  const grantedIds = new Set(viewers.map((v) => v.userId));
  const needle = query.trim().toLowerCase();
  const shown = members.filter((m) => m.role !== 'owner' && !m.isSelf &&
    (!needle || m.name.toLowerCase().includes(needle) ||
      m.email.toLowerCase().includes(needle)));

  const submit = async () => {
    if (!selectedId || !api.createGrant || busy) return;
    if (reason.trim().length < 8) {
      setError('Lý do cấp quyền cần ít nhất 8 ký tự.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.createGrant(selectedId, {
        threadId, reason: reason.trim(),
        expiresAt: new Date(
          Date.now() + Number(expiryDays) * 24 * 3600 * 1000).toISOString(),
      });
      await onChanged();
      onClose();
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AccessibleDialog open={open} title="Thêm người quan sát"
      description={`Cấp quyền xem “${threadTitle}” ở Monitor. Người quan sát không gửi tin được.`}
      onClose={onClose}>
      <div className="flex min-w-0 flex-col gap-[var(--space-3)]">
        <Input type="search" value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Tìm theo tên hoặc email" aria-label="Tìm thành viên" />
        <ul aria-label="Thành viên" className="max-h-56 overflow-y-auto">
          {shown.length === 0 ? (
            <li className="p-[var(--space-3)] text-[var(--text-secondary)]">
              Không có thành viên nào khớp.
            </li>
          ) : shown.map((member) => {
            const already = grantedIds.has(member.id);
            return (
              <li key={member.id}>
                <button type="button" disabled={already}
                  aria-pressed={selectedId === member.id}
                  onClick={() => setSelectedId(member.id)}
                  className={`flex min-h-11 w-full items-center gap-[var(--space-3)] rounded-[var(--radius-md)] px-[var(--space-3)] py-[var(--space-2)] text-left ${
                    selectedId === member.id
                      ? 'bg-[var(--bg-selected)]' : 'hover:bg-[var(--bg-hover)]'
                  } ${already ? 'cursor-not-allowed opacity-60' : ''}`}>
                  <Avatar name={member.name || member.email} size="sm" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-[var(--text-primary)]">
                      {member.name}
                    </span>
                    <span className={metaCls}>
                      {member.email} · {ROLE_LABELS[member.role]}
                      {already ? ' · Đã có quyền' : ''}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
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
            <option value="30">30 ngày</option>
            <option value="90">90 ngày</option>
            <option value="365">1 năm</option>
          </select>
        </label>
        {error && <p role="alert" className="text-[var(--status-error)]">{error}</p>}
        <div className="flex flex-wrap justify-end gap-[var(--space-2)]">
          <Button variant="outline" disabled={busy} onClick={onClose}>Huỷ</Button>
          <Button disabled={busy || !selectedId} onClick={() => void submit()}>
            {busy ? 'Đang cấp…' : 'Cấp quyền xem'}
          </Button>
        </div>
      </div>
    </AccessibleDialog>
  );
}
