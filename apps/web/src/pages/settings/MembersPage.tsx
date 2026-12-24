import { useMemo, useState } from 'react';
import { Avatar } from '@/components/shared/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PageEmpty, PageError, PageLoading } from '@/components/page-state';
import { useApiOptional } from '@/lib/auth';
import {
  createIdentityApi, ROLE_LABELS,
  type IdentityApi, type Invite, type Member, type MemberRole,
} from '@/lib/identity-api';
import { InviteDialog } from './InviteDialog';
import { MemberDetailDialog } from './MemberDetailDialog';
import { StepUpDialog } from './StepUpDialog';
import { useMembers } from './use-members';

export interface MembersPageProps {
  /** Injected identity client for tests; defaults to the session client. */
  api?: IdentityApi;
  /** Caller role when known upstream; else read from the members API. */
  currentRole?: MemberRole;
}

const cardCls =
  'flex min-w-0 flex-wrap items-center gap-[var(--space-3)] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)] shadow-[var(--shadow-xs)]';
const metaCls =
  'text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]';

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('vi-VN');
}

/**
 * Settings > Members (M9 Slice 2): member list, pending invites
 * with resend/revoke, invite dialog. Cards wrap on mobile.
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
  const [inviteOpen, setInviteOpen] = useState(false);
  const [invitePreset, setInvitePreset] =
    useState<{ email: string; role: Invite['role'] } | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<Invite | null>(null);
  const [detailMember, setDetailMember] = useState<Member | null>(null);
  const [query, setQuery] = useState('');
  const currentRole = roleProp ?? state.currentRole;
  const canInviteAdmin = state.capabilities?.canInviteAdmin ?? currentRole === 'owner';
  const canManageGrants = state.capabilities?.canManageGrants ?? currentRole === 'owner';
  const liveDetail = detailMember
    ? state.members.find((m) => m.id === detailMember.id) ?? detailMember
    : null;
  const hasData = state.members.length > 0 || state.invites.length > 0;
  const needle = query.trim().toLowerCase();
  const hit = (text: string) => text.toLowerCase().includes(needle);
  const members = needle
    ? state.members.filter((m) => hit(m.name) || hit(m.email))
    : state.members;
  const invites = needle
    ? state.invites.filter((i) => hit(i.email)) : state.invites;

  return (
    <section className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-[var(--space-5)]">
      <header className="flex flex-wrap items-start justify-between gap-[var(--space-3)]">
        <div className="min-w-0">
          <h2 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">
            Thành viên
          </h2>
          <p className="mt-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
            {state.organizationName ? `${state.organizationName} · ` : ''}
            Mời người mới bằng email, bấm vào thành viên để quản lý vai trò, khoá tài khoản và quyền xem hội thoại.
          </p>
        </div>
        <Button onClick={() => { setInvitePreset(null); setInviteOpen(true); }}>
          <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)]" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" />
          </svg>
          Mời thành viên
        </Button>
      </header>

      {hasData && (
        <SearchInput label="Tìm thành viên hoặc lời mời" hideLabel
          placeholder="Tìm theo tên hoặc email"
          value={query} onValueChange={setQuery} />
      )}

      {state.notice && (
        <p role="status" className="rounded-[var(--radius-md)] bg-[var(--status-success-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-success)]">
          {state.notice}
        </p>
      )}
      {state.error && hasData && (
        <p role="alert" className="rounded-[var(--radius-md)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]">
          {state.error}
        </p>
      )}

      {state.loading && !hasData ? (
        <PageLoading label="Đang tải thành viên" />
      ) : state.error && !hasData ? (
        <PageError title="Không tải được thành viên" message={state.error} onRetry={() => void state.load()} />
      ) : (
        <>
          <div>
            <h3 className="mb-[var(--space-2)] text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] font-semibold text-[var(--text-primary)]">
              Thành viên ({state.members.length})
            </h3>
            {members.length === 0 ? (
              <PageEmpty title={needle ? 'Không tìm thấy thành viên nào khớp' : 'Chưa có thành viên nào'} />
            ) : (
              <ul className="flex flex-col gap-[var(--space-2)]">
                {members.map((member) => (
                  <li key={member.id} className={cardCls}>
                    <Avatar name={member.name || member.email} size="md" />
                    <div className="min-w-0 flex-1 basis-40">
                      <p className="truncate text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--text-primary)]">
                        {member.name}
                        {member.isSelf && <span className="font-normal text-[var(--text-muted)]"> (bạn)</span>}
                      </p>
                      <p className={`${metaCls} break-all`}>{member.email}</p>
                      <p className={metaCls}>Tham gia {formatDate(member.joinedAt)}</p>
                    </div>
                    <Badge variant={member.role === 'owner' ? 'primary' : 'neutral'}>
                      {ROLE_LABELS[member.role]}
                    </Badge>
                    {member.status && member.status !== 'active' && (
                      <Badge variant="warning">
                        {member.status === 'locked' ? 'Bị khóa' : member.status}
                      </Badge>
                    )}
                    <Button size="sm" variant="outline"
                      aria-label={`Chi tiết thành viên ${member.name}`}
                      onClick={() => setDetailMember(member)}>
                      Chi tiết
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <h3 className="mb-[var(--space-2)] text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] font-semibold text-[var(--text-primary)]">
              Lời mời đang chờ ({state.invites.length})
            </h3>
            {invites.length === 0 ? (
              <PageEmpty title={needle ? 'Không tìm thấy lời mời nào khớp' : 'Không có lời mời nào đang chờ'} />
            ) : (
              <ul className="flex flex-col gap-[var(--space-2)]">
                {invites.map((invite) => (
                  <li key={invite.id} className={cardCls}>
                    <Avatar name={invite.email} size="md" tone="neutral" />
                    <div className="min-w-0 flex-1 basis-40">
                      <p className="break-all text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--text-primary)]">
                        {invite.email}
                      </p>
                      <p className={metaCls}>
                        {invite.status === 'expired' ? 'Đã hết hạn' : 'Hết hạn'} {formatDate(invite.expiresAt)}
                        {invite.invitedByName ? ` · mời bởi ${invite.invitedByName}` : ''}
                        {(invite.grantThreadIds?.length ?? 0) > 0
                          ? ` · cấp trước ${invite.grantThreadIds!.length} hội thoại` : ''}
                        {invite.mailStatus === 'failed' ? ' · gửi thư lỗi' : ''}
                      </p>
                    </div>
                    <Badge variant="neutral">{ROLE_LABELS[invite.role]}</Badge>
                    <Badge variant={invite.status === 'expired' ? 'destructive' : 'warning'} dot>
                      {invite.status === 'expired' ? 'Hết hạn' : 'Đang chờ'}
                    </Badge>
                    <div className="flex flex-wrap gap-[var(--space-2)]">
                      <Button
                        size="sm" variant="outline"
                        disabled={state.busyId === invite.id}
                        onClick={() => {
                          if (invite.status === 'expired' && invite.role === 'monitor') {
                            setInvitePreset({ email: invite.email, role: invite.role });
                            setInviteOpen(true);
                          } else {
                            void state.resend(invite);
                          }
                        }}
                        aria-label={`Gửi lại lời mời tới ${invite.email}`}
                      >
                        Gửi lại
                      </Button>
                      {invite.status === 'pending' && (
                        <Button
                          size="sm" variant="destructive-outline"
                          disabled={state.busyId === invite.id}
                          onClick={() => setRevokeTarget(invite)}
                          aria-label={`Thu hồi lời mời tới ${invite.email}`}
                        >
                          Thu hồi
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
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
      <StepUpDialog open={state.stepUp.open}
        onClose={state.stepUp.cancel}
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
