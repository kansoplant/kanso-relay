import { useEffect, useState } from 'react';
import { AccessibleDialog } from '@/components/AccessibleDialog';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Avatar } from '@/components/shared/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import {
  ROLE_LABELS,
  type HumanGrant, type IdentityApi, type Member, type MemberRole,
} from '@/lib/identity-api';
import { MemberGrantsSection } from './MemberGrantsSection';
import { StepUpDialog } from './StepUpDialog';
import { useMemberDetail } from './use-member-detail';
import type { StepUpCoordinator } from './use-step-up-coordinator';
import { avatarToneFor, formatDate, memberStatus } from './visual-helpers';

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

const metaCls =
  'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]';
const labelCls =
  'text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-medium text-[var(--text-secondary)]';
const valueCls =
  'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] font-medium text-[var(--text-primary)]';

/**
 * Member detail: centred modal max-w672 on sm+, bottom sheet
 * sliding up on phones (Owner 2026-12-25, replacing the right
 * slide-over; same presentation as the agent/token detail).
 * Avatar 48, two-column info grid, role select + Lưu, view
 * grants in a divider box, full-width error-bg actions at the
 * end. Logic, permissions and step-up are unchanged; controls
 * render only with server capability and the server re-checks
 * every action. The file keeps its historical Drawer name:
 * snapshot pushes cannot delete the old path.
 */
export function MemberDetailDialog({
  api, member, currentRole, canManageGrants, onClose, onChanged, stepUp,
}: MemberDetailDialogProps) {
  const state = useMemberDetail(api, member, onChanged, stepUp);
  const [role, setRole] = useState<Exclude<MemberRole, 'owner'>>('participant');
  const [revokeTarget, setRevokeTarget] = useState<HumanGrant | null>(null);
  const [confirmAction, setConfirmAction] =
    useState<'role' | 'lock' | 'unlock' | 'sessions' | null>(null);

  // The role select starts from the member's real role (owner
  // has no selectable target role, so it starts at participant).
  const memberId = member?.id;
  const memberRole = member?.role;
  useEffect(() => {
    if (memberRole) setRole(memberRole === 'owner' ? 'participant' : memberRole);
  }, [memberId, memberRole]);

  if (!member) return null;
  const isOwner = currentRole === 'owner';
  const manageable = isOwner ||
    (currentRole === 'admin' &&
      (member.role === 'participant' || member.role === 'monitor'));
  const status = memberStatus(member.status);
  const locked = status.locked;
  const activeGrants = state.grants.filter((g) => g.active);
  const isLastGrant = member.role === 'monitor' && activeGrants.length === 1 &&
    revokeTarget?.id === activeGrants[0].id;
  const roleOptions: Array<Exclude<MemberRole, 'owner'>> = isOwner
    ? ['participant', 'monitor', 'admin'] : ['participant', 'monitor'];
  const canManage = manageable && !member.isSelf;

  return (
    <AccessibleDialog
      open size="lg" structured
      title="Chi tiết thành viên"
      description={member.email}
      onClose={onClose}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-[var(--space-5)] overflow-y-auto p-[var(--space-5)] sm:p-[var(--space-6)]">
        <div className="flex min-w-0 items-center gap-[var(--space-3)]">
          <Avatar name={member.name || member.email}
            tone={avatarToneFor(member.id)} size="lg" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[length:var(--text-title-sm)] leading-[var(--leading-title-sm)] font-semibold text-[var(--text-primary)]">
              {member.name}{member.isSelf ? ' (bạn)' : ''}
            </p>
            <p className={`${metaCls} truncate`}>{member.email}</p>
          </div>
          <Badge variant={member.role === 'owner' ? 'primary' : 'neutral'}>
            {ROLE_LABELS[member.role]}
          </Badge>
          <Badge variant={status.variant} dot>{status.label}</Badge>
        </div>

        <dl className="grid grid-cols-2 gap-[var(--space-4)]">
          {[
            ['Ngày tham gia', formatDate(member.joinedAt)],
            ['Đăng nhập', (member.providers ?? []).includes('google')
              ? 'Google' : 'Tài khoản riêng'],
            ['Xác thực hai lớp', member.totpVerified ? 'Đã bật' : 'Chưa bật'],
            ['Trạng thái', status.label],
          ].map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className={labelCls}>{label}</dt>
              <dd className={`${valueCls} mt-[var(--space-1)]`}>{value}</dd>
            </div>
          ))}
        </dl>

        {state.notice && (
          <p role="status" className="rounded-[var(--radius-sm)] bg-[var(--status-success-bg)] p-[var(--space-3)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--status-success)]">
            {state.notice}
          </p>
        )}
        {state.error && (
          <p role="alert" className="rounded-[var(--radius-sm)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--status-error)]">
            {state.error}
          </p>
        )}

        {canManage && (
          <section aria-label="Đổi vai trò" className="flex flex-col gap-[var(--space-2)]">
            <label
              htmlFor="member-role-select"
              className="text-[length:var(--text-title-sm)] leading-[var(--leading-title-sm)] font-semibold text-[var(--text-primary)]"
            >
              Đổi vai trò
            </label>
            <div className="flex items-start gap-[var(--space-2)]">
              <div className="min-w-0 flex-1">
                <Select
                  id="member-role-select"
                  value={role}
                  onChange={(event) =>
                    setRole(event.target.value as Exclude<MemberRole, 'owner'>)}
                  aria-label="Vai trò mới"
                >
                  {roleOptions.map((value) => (
                    <option key={value} value={value}>{ROLE_LABELS[value]}</option>
                  ))}
                </Select>
              </div>
              <Button variant="outline" disabled={state.busy || role === member.role}
                onClick={() => setConfirmAction('role')}>
                Lưu
              </Button>
            </div>
          </section>
        )}

        <MemberGrantsSection api={api} stepUp={state.stepUp}
          member={member} grants={state.grants}
          loading={state.loading} busy={state.busy}
          canManageGrants={canManageGrants}
          onRevoke={setRevokeTarget} run={state.run} setError={state.setError} />

        {canManage && (
          <section
            aria-label="Quản lý tài khoản"
            className="mt-auto flex flex-col gap-[var(--space-2)] border-t border-[var(--border-default)] pt-[var(--space-4)]"
          >
            <Button variant="destructive-outline" disabled={state.busy}
              className="w-full bg-[var(--status-error-bg)] hover:bg-[var(--status-error-bg)]"
              onClick={() => setConfirmAction('sessions')}>
              Thu hồi mọi phiên đăng nhập
            </Button>
            {locked ? (
              <Button variant="outline" className="w-full" disabled={state.busy}
                onClick={() => setConfirmAction('unlock')}>
                Mở khóa tài khoản
              </Button>
            ) : (
              <Button variant="destructive-outline" disabled={state.busy}
                className="w-full bg-[var(--status-error-bg)] hover:bg-[var(--status-error-bg)]"
                onClick={() => setConfirmAction('lock')}>
                Khóa tài khoản
              </Button>
            )}
          </section>
        )}
      </div>

      <ConfirmDialog
        open={revokeTarget !== null}
        title={isLastGrant ? 'Thu hồi quyền xem cuối cùng?' : 'Thu hồi quyền xem?'}
        description={isLastGrant
          ? 'Đây là hội thoại duy nhất vai trò Chỉ xem này xem được. Thu hồi xong họ sẽ không thấy hội thoại nào trong Monitor.'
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
            : confirmAction === 'lock' ? 'Khóa tài khoản này?'
            : confirmAction === 'unlock' ? 'Mở khóa tài khoản này?'
            : 'Thu hồi mọi phiên đăng nhập?'}
        description={
          confirmAction === 'lock'
            ? 'Khóa sẽ thu hồi mọi quyền xem và phiên đăng nhập ngay lập tức.'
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
        <StepUpDialog open={state.stepUp.open} onClose={state.stepUp.cancel}
          onSubmit={state.stepUp.submit} />
      )}
    </AccessibleDialog>
  );
}
