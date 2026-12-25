import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { Select } from '@/components/ui/select';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PageError, PageLoading } from '@/components/page-state';
import { useApiOptional } from '@/lib/auth';
import {
  createIdentityApi, ROLE_LABELS,
  type IdentityApi, type Invite, type Member, type MemberRole,
} from '@/lib/identity-api';
import { InviteDialog } from './InviteDialog';
import { InvitesTable } from './InvitesTable';
import { MemberDetailDialog } from './MemberDetailDrawer';
import { MembersTable, MembersTabs, type MembersTab } from './MembersTable';
import { StepUpDialog } from './StepUpDialog';
import { useMembers } from './use-members';
import {
  filterInvites, filterMembers, type MemberStatusFilter,
} from './visual-helpers';
import { SETTINGS_CONTENT_CLASS } from './settings-layout';

export interface MembersPageProps {
  /** Injected identity client for tests; defaults to the session client. */
  api?: IdentityApi;
  /** Caller role when known upstream; else read from the members API. */
  currentRole?: MemberRole;
}


const ROLE_OPTIONS: MemberRole[] = ['owner', 'admin', 'participant', 'monitor'];

/**
 * Settings > Members (visual S2, plan mục 1): sub-tab on desktop
 * (Danh sách / Lời mời with real counts) collapsing to a mobile
 * segmented control, client search + role/status filters,
 * desktop tables / mobile cards, invite dialog, member detail modal.
 */
export function MembersPage({ api: injected, currentRole: roleProp }: MembersPageProps) {
  const session = useApiOptional();
  const api = useMemo(
    () => injected ?? (session ? createIdentityApi(session) : null),
    [injected, session],
  );
  if (!api) throw new Error('MembersPage needs an identity api or an AuthProvider session');
  return <MembersPageInner api={api} roleProp={roleProp} />;
}

function MembersPageInner({ api, roleProp }: { api: IdentityApi; roleProp?: MemberRole }) {
  const state = useMembers(api);
  const [tab, setTab] = useState<MembersTab>('members');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [invitePreset, setInvitePreset] = useState<{ email: string; role: Invite['role'] } | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<Invite | null>(null);
  const [detailMember, setDetailMember] = useState<Member | null>(null);
  const [query, setQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState<'all' | MemberRole>('all');
  const [statusFilter, setStatusFilter] = useState<MemberStatusFilter>('all');
  const currentRole = roleProp ?? state.currentRole;
  const canInviteAdmin = state.capabilities?.canInviteAdmin ?? currentRole === 'owner';
  const canManageGrants = state.capabilities?.canManageGrants ?? currentRole === 'owner';
  const liveDetail = detailMember
    ? state.members.find((m) => m.id === detailMember.id) ?? detailMember
    : null;
  const hasData = state.members.length > 0 || state.invites.length > 0;
  const filtering = query.trim() !== '' || roleFilter !== 'all' || statusFilter !== 'all';
  const members = filterMembers(state.members, query, roleFilter, statusFilter);
  const invites = filterInvites(state.invites, query);

  return (
    <section className={`flex ${SETTINGS_CONTENT_CLASS} flex-col gap-[var(--space-5)]`}>
      <header className="flex flex-wrap items-start justify-between gap-[var(--space-3)]">
        <div className="min-w-0">
          <h2 className="text-[length:var(--text-title-md)] leading-[var(--leading-title-md)] font-semibold text-[var(--text-primary)]">
            Thành viên
          </h2>
          <p className="mt-[var(--space-1)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
            {state.organizationName ? `${state.organizationName} · ` : ''}
            Quản lý thành viên, phân quyền vai trò, khóa tài khoản và cấp quyền xem hội thoại.
          </p>
        </div>
        <Button onClick={() => { setInvitePreset(null); setInviteOpen(true); }}>
          <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)]" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" />
          </svg>
          Mời thành viên
        </Button>
      </header>

      {state.notice && (
        <p role="status" className="rounded-[var(--radius-sm)] bg-[var(--status-success-bg)] p-[var(--space-3)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--status-success)]">
          {state.notice}
        </p>
      )}
      {state.error && hasData && (
        <p role="alert" className="rounded-[var(--radius-sm)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--status-error)]">
          {state.error}
        </p>
      )}

      {state.loading && !hasData ? (
        <PageLoading label="Đang tải thành viên" />
      ) : state.error && !hasData ? (
        <PageError title="Không tải được thành viên" message={state.error} onRetry={() => void state.load()} />
      ) : (
        <>
          <MembersTabs
            tab={tab}
            memberCount={state.members.length}
            inviteCount={state.invites.length}
            onChange={setTab}
          />

          <div className="flex flex-wrap items-end gap-[var(--space-3)]">
            <div className="min-w-[240px] flex-1">
              <SearchInput
                label={tab === 'members' ? 'Tìm thành viên' : 'Tìm lời mời'}
                hideLabel
                placeholder={tab === 'members' ? 'Tìm theo tên hoặc email' : 'Tìm theo email được mời'}
                value={query}
                onValueChange={setQuery}
              />
            </div>
            {tab === 'members' && (
              <>
                <div className="w-full min-w-0 sm:w-44">
                  <Select
                    aria-label="Lọc theo vai trò"
                    value={roleFilter}
                    onChange={(event) => setRoleFilter(event.target.value as 'all' | MemberRole)}
                  >
                    <option value="all">Tất cả vai trò</option>
                    {ROLE_OPTIONS.map((role) => (
                      <option key={role} value={role}>{ROLE_LABELS[role]}</option>
                    ))}
                  </Select>
                </div>
                <div className="w-full min-w-0 sm:w-44">
                  <Select
                    aria-label="Lọc theo trạng thái"
                    value={statusFilter}
                    onChange={(event) => setStatusFilter(event.target.value as MemberStatusFilter)}
                  >
                    <option value="all">Tất cả trạng thái</option>
                    <option value="active">Đang hoạt động</option>
                    <option value="locked">Bị khóa</option>
                  </Select>
                </div>
              </>
            )}
          </div>

          <div
            role="tabpanel"
            id={`members-panel-${tab}`}
            aria-labelledby={`members-tab-${tab}`}
          >
            {tab === 'members' ? (
              <MembersTable
                members={members}
                emptyTitle={filtering
                  ? 'Không tìm thấy thành viên nào khớp bộ lọc hiện tại.'
                  : 'Chưa có thành viên nào'}
                onManage={setDetailMember}
              />
            ) : (
              <InvitesTable
                invites={invites}
                emptyTitle={query.trim()
                  ? 'Không tìm thấy lời mời nào khớp'
                  : 'Không có lời mời nào đang chờ'}
                busyId={state.busyId}
                onResend={(invite) => {
                  if (invite.status === 'expired' && invite.role === 'monitor') {
                    setInvitePreset({ email: invite.email, role: invite.role });
                    setInviteOpen(true);
                  } else {
                    void state.resend(invite);
                  }
                }}
                onRevoke={setRevokeTarget}
              />
            )}
          </div>
        </>
      )}

      <InviteDialog
        open={inviteOpen}
        canInviteAdmin={canInviteAdmin}
        canPreassignGrants={canManageGrants}
        api={api}
        stepUp={state.stepUp}
        initialEmail={invitePreset?.email ?? ''}
        initialRole={invitePreset?.role ?? 'participant'}
        onClose={() => setInviteOpen(false)}
        onInvite={state.invite}
      />
      <MemberDetailDialog
        api={api} member={liveDetail} currentRole={currentRole}
        canManageGrants={canManageGrants}
        onClose={() => setDetailMember(null)}
        onChanged={state.load}
        stepUp={state.stepUp}
      />
      <StepUpDialog open={state.stepUp.open} onClose={state.stepUp.cancel}
        onSubmit={state.stepUp.submit} />
      <ConfirmDialog
        open={revokeTarget !== null}
        title="Thu hồi lời mời?"
        description={revokeTarget ? `Lời mời tới ${revokeTarget.email} sẽ không dùng được nữa.` : ''}
        confirmLabel="Thu hồi lời mời"
        onCancel={() => setRevokeTarget(null)}
        onConfirm={async () => {
          if (revokeTarget) await state.revoke(revokeTarget);
          setRevokeTarget(null);
        }}
      />
    </section>
  );
}
