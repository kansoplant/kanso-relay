import { useMemo, useState } from 'react';
import { Avatar } from '@/components/shared/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PageEmpty, PageError, PageLoading } from '@/components/page-state';
import { useApiOptional } from '@/lib/auth';
import {
  createIdentityApi, ROLE_LABELS,
  type IdentityApi, type Invite, type MemberRole,
} from '@/lib/identity-api';
import { InviteDialog } from './InviteDialog';
import { useMembers } from './use-members';

export interface MembersPageProps {
  /** Injected identity client for tests; defaults to the session client. */
  api?: IdentityApi;
  /** Caller role when known upstream; otherwise read from the members API. */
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
 * Settings > Members (M9 Slice 2, narrowed): read-only member list,
 * pending invites with resend/revoke, invite-by-email dialog.
 * Cards wrap on mobile — no table, no horizontal overflow.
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
  const [revokeTarget, setRevokeTarget] = useState<Invite | null>(null);
  const currentRole = roleProp ?? state.currentRole;
  const canInviteAdmin = currentRole === 'owner';
  const hasData = state.members.length > 0 || state.invites.length > 0;

  return (
    <section className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-[var(--space-5)]">
      <header className="flex flex-wrap items-start justify-between gap-[var(--space-3)]">
        <div className="min-w-0">
          <h2 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">
            Thành viên
          </h2>
          <p className="mt-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
            {state.organizationName ? `${state.organizationName} · ` : ''}
            Danh sách thành viên chỉ xem. Mời người mới bằng email, vai trò được chốt sẵn trong lời mời.
          </p>
        </div>
        <Button onClick={() => setInviteOpen(true)}>
          <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)]" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" />
          </svg>
          Mời thành viên
        </Button>
      </header>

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
            {state.members.length === 0 ? (
              <PageEmpty title="Chưa có thành viên nào" />
            ) : (
              <ul className="flex flex-col gap-[var(--space-2)]">
                {state.members.map((member) => (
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
                      <Badge variant="warning">{member.status}</Badge>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <h3 className="mb-[var(--space-2)] text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] font-semibold text-[var(--text-primary)]">
              Lời mời đang chờ ({state.invites.length})
            </h3>
            {state.invites.length === 0 ? (
              <PageEmpty title="Không có lời mời nào đang chờ" />
            ) : (
              <ul className="flex flex-col gap-[var(--space-2)]">
                {state.invites.map((invite) => (
                  <li key={invite.id} className={cardCls}>
                    <Avatar name={invite.email} size="md" tone="neutral" />
                    <div className="min-w-0 flex-1 basis-40">
                      <p className="break-all text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--text-primary)]">
                        {invite.email}
                      </p>
                      <p className={metaCls}>
                        {invite.status === 'expired' ? 'Đã hết hạn' : 'Hết hạn'} {formatDate(invite.expiresAt)}
                        {invite.invitedByName ? ` · mời bởi ${invite.invitedByName}` : ''}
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
                        onClick={() => void state.resend(invite)}
                        aria-label={`Gửi lại lời mời tới ${invite.email}`}
                      >
                        Gửi lại
                      </Button>
                      {invite.status === 'pending' && (
                        <Button
                          size="sm" variant="ghost"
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
        onClose={() => setInviteOpen(false)}
        onInvite={state.invite}
      />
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
