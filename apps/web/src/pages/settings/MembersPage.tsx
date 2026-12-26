import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PageError, PageLoading } from '@/components/page-state';
import { useApiOptional } from '@/lib/auth';
import {
  createIdentityApi,
  type IdentityApi, type Invite, type Member, type MemberRole,
} from '@/lib/identity-api';
import { InviteDialog } from './InviteDialog';
import { InvitesTable } from './InvitesTable';
import { MemberDetailDialog } from './MemberDetailDrawer';
import { MembersTable, MembersTabs, type MembersTab } from './MembersTable';
import { MembersToolbar } from './MembersToolbar';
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

/**
 * Settings > Members (Owner reference 2026-12-26): compact header
 * with a "+ Mời" button, search row with an advanced-filter icon
 * button opening a panel holding the role/status filters, a
 * segmented control "Thành viên (n) / Lời mời (n)" with real
 * counts, desktop tables / mobile cards, invite dialog, member
 * detail modal. Filtering stays client-side on loaded data.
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
    <section className={`flex ${SETTINGS_CONTENT_CLASS} flex-col gap-[var(--space-4)]`}>
      <header className="flex items-center justify-between gap-[var(--space-3)]">
        <h2 className="min-w-0 truncate text-[length:var(--text-title-md)] leading-[var(--leading-title-md)] font-semibold text-[var(--text-primary)]">
          Thành viên
        </h2>
        <Button
          aria-label="Mời thành viên"
          className="shrink-0"
          onClick={() => { setInvitePreset(null); setInviteOpen(true); }}
        >
          <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
          Mời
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
          <MembersToolbar
            tab={tab}
            query={query}
            onQueryChange={setQuery}
            roleFilter={roleFilter}
            onRoleFilterChange={setRoleFilter}
            statusFilter={statusFilter}
            onStatusFilterChange={setStatusFilter}
          />

          <MembersTabs
            tab={tab}
            memberCount={state.members.length}
            inviteCount={state.invites.length}
            onChange={setTab}
          />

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
