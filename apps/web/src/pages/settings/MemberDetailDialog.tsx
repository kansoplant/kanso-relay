import { useState } from 'react';
import { AccessibleDialog } from '@/components/AccessibleDialog';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Avatar } from '@/components/shared/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Radio } from '@/components/ui/input';
import {
  ROLE_LABELS,
  type HumanGrant, type IdentityApi, type Member, type MemberRole,
} from '@/lib/identity-api';
import { MemberGrantsSection } from './MemberGrantsSection';
import { StepUpDialog } from './StepUpDialog';
import { useMemberDetail } from './use-member-detail';
import type { StepUpCoordinator } from './use-step-up-coordinator';

export interface MemberDetailDialogProps {
  api: IdentityApi;
  member: Member | null;
  currentRole: MemberRole | null;
  canManageGrants: boolean;
  onClose: () => void;
  onChanged: () => Promise<void>;
  /**
   * Shared Members step-up coordinator (MembersPage renders its
   * StepUpDialog). Omit only standalone: the dialog then renders
   * its own StepUpDialog for grants load + detail actions.
   */
  stepUp?: StepUpCoordinator;
}

const metaCls = 'text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]';

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('vi-VN');
}

/**
 * Member detail (Slice 3): role, lock/unlock, session revoke and
 * per-thread view grants. Controls render only with server
 * capability; the server re-checks every action.
 */
export function MemberDetailDialog({
  api, member, currentRole, canManageGrants, onClose, onChanged, stepUp,
}: MemberDetailDialogProps) {
  const state = useMemberDetail(api, member, onChanged, stepUp);
  const [role, setRole] = useState<Exclude<MemberRole, 'owner'>>('participant');
  const [revokeTarget, setRevokeTarget] = useState<HumanGrant | null>(null);
  const [confirmAction, setConfirmAction] = useState<
    'role' | 'lock' | 'unlock' | 'sessions' | null>(null);

  if (!member) return null;
  const isOwner = currentRole === 'owner';
  const manageable = isOwner ||
    (currentRole === 'admin' &&
      (member.role === 'participant' || member.role === 'monitor'));
  const locked = member.status === 'locked';
  const activeGrants = state.grants.filter((g) => g.active);
  const isLastGrant = member.role === 'monitor' && activeGrants.length === 1 &&
    revokeTarget?.id === activeGrants[0].id;
  const roleOptions: Array<Exclude<MemberRole, 'owner'>> = isOwner
    ? ['participant', 'monitor', 'admin'] : ['participant', 'monitor'];

  return (
    <AccessibleDialog open size="lg" title="Chi tiết thành viên"
      description={member.email} onClose={onClose}>
      <div className="flex min-w-0 flex-col gap-[var(--space-4)]">
        <div className="flex flex-wrap items-center gap-[var(--space-3)]">
          <Avatar name={member.name || member.email} size="md" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold text-[var(--text-primary)]">
              {member.name}{member.isSelf ? ' (bạn)' : ''}
            </p>
            <p className={metaCls}>
              Tham gia {formatDate(member.joinedAt)} ·{' '}
              {(member.providers ?? []).includes('google') ? 'Google' : 'Tài khoản riêng'}
              {member.totpVerified ? ' · Đã bật hai lớp' : ' · Chưa bật hai lớp'}
            </p>
          </div>
          <Badge variant={member.role === 'owner' ? 'primary' : 'neutral'}>
            {ROLE_LABELS[member.role]}
          </Badge>
          <Badge variant={locked ? 'warning' : 'neutral'}>
            {locked ? 'Bị khóa' : 'Đang hoạt động'}
          </Badge>
        </div>

        {state.notice && <p role="status" className="rounded-[var(--radius-md)] bg-[var(--status-success-bg)] p-[var(--space-3)] text-[var(--status-success)]">{state.notice}</p>}
        {state.error && <p role="alert" className="rounded-[var(--radius-md)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[var(--status-error)]">{state.error}</p>}

        <MemberGrantsSection api={api} stepUp={state.stepUp}
          member={member} grants={state.grants}
          loading={state.loading} busy={state.busy}
          canManageGrants={canManageGrants}
          onRevoke={setRevokeTarget} run={state.run} setError={state.setError} />
        {manageable && !member.isSelf && (
          <section aria-label="Quản lý thành viên" className="flex flex-col gap-[var(--space-3)]">
            <h3 className="font-semibold text-[var(--text-primary)]">Quản lý</h3>
            <fieldset className="flex flex-wrap gap-[var(--space-2)]">
              <legend className="mb-[var(--space-1)] font-medium text-[var(--text-primary)]">
                Đổi vai trò
              </legend>
              {roleOptions.map((value) => (
                <label key={value}
                  className="flex min-h-11 cursor-pointer items-center gap-[var(--space-2)] rounded-[var(--radius-md)] border border-[var(--border-default)] px-[var(--space-3)]">
                  <Radio name="member-role" value={value} checked={role === value}
                    onChange={() => setRole(value)} />
                  {ROLE_LABELS[value]}
                </label>
              ))}
              <Button size="sm" variant="outline" disabled={state.busy || role === member.role}
                onClick={() => setConfirmAction('role')}>
                Đổi vai
              </Button>
            </fieldset>
            <div className="flex flex-wrap gap-[var(--space-2)]">
              <Button size="sm" variant="outline" disabled={state.busy}
                onClick={() => setConfirmAction(locked ? 'unlock' : 'lock')}>
                {locked ? 'Mở khoá tài khoản' : 'Khoá tài khoản'}
              </Button>
              <Button size="sm" variant="outline" disabled={state.busy}
                onClick={() => setConfirmAction('sessions')}>
                Thu hồi mọi phiên đăng nhập
              </Button>
            </div>
          </section>
        )}
      </div>

      <ConfirmDialog
        open={revokeTarget !== null}
        title={isLastGrant ? 'Thu hồi quyền xem cuối cùng?' : 'Thu hồi quyền xem?'}
        description={isLastGrant
          ? 'Đây là hội thoại duy nhất Monitor này xem được. Thu hồi xong họ sẽ không thấy hội thoại nào trong Monitor.'
          : `Thu hồi quyền xem ${revokeTarget?.threadTitle ?? 'hội thoại này'}?`}
        confirmLabel="Thu hồi quyền"
        onCancel={() => setRevokeTarget(null)}
        onConfirm={async () => {
          if (revokeTarget && api.revokeGrant) {
            await state.run(() => api.revokeGrant!(member.id, revokeTarget.id, {
              reason: 'Thu hồi quyền xem theo quản trị',
              acknowledgeLastGrant: isLastGrant,
            }).then(() => undefined), 'Đã thu hồi quyền xem.');
          }
          setRevokeTarget(null);
        }}
      />
      <ConfirmDialog
        open={confirmAction !== null}
        title={
          confirmAction === 'role' ? `Đổi vai thành ${ROLE_LABELS[role]}?`
            : confirmAction === 'lock' ? 'Khoá tài khoản này?'
            : confirmAction === 'unlock' ? 'Mở khoá tài khoản này?'
            : 'Thu hồi mọi phiên đăng nhập?'}
        description={
          confirmAction === 'lock'
            ? 'Khoá sẽ thu hồi mọi quyền xem và phiên đăng nhập ngay lập tức.'
            : confirmAction === 'sessions'
              ? 'Thành viên sẽ phải đăng nhập lại trên mọi thiết bị.'
              : 'Thay đổi có hiệu lực ngay ở yêu cầu kế tiếp.'}
        confirmLabel="Xác nhận"
        onCancel={() => setConfirmAction(null)}
        onConfirm={async () => {
          if (confirmAction === 'role' && api.changeMemberRole) {
            await state.run(() => api.changeMemberRole!(member.id, role),
              'Đã đổi vai trò.');
          } else if ((confirmAction === 'lock' || confirmAction === 'unlock') &&
              api.setMemberLocked) {
            await state.run(
              () => api.setMemberLocked!(member.id, confirmAction === 'lock'),
              confirmAction === 'lock' ? 'Đã khóa tài khoản.' : 'Đã mở khóa tài khoản.');
          } else if (confirmAction === 'sessions' && api.revokeMemberSessions) {
            await state.run(
              () => api.revokeMemberSessions!(member.id).then(() => undefined),
              'Đã thu hồi mọi phiên đăng nhập.');
          }
          setConfirmAction(null);
        }}
      />
      {!stepUp && (
        <StepUpDialog open={state.stepUp.open}
          onClose={state.stepUp.cancel}
          onSubmit={state.stepUp.submit} />
      )}
    </AccessibleDialog>
  );
}
