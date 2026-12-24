import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Table, TableBody, TableCell, TableEmptyRow, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { ROLE_LABELS, type Invite } from '@/lib/identity-api';
import { formatDate } from './visual-helpers';

/**
 * Pending invites (visual S2, plan mục 1): desktop table in a
 * radius-12 card — Email / Vai trò / Hội thoại được xem (real
 * grant count only; thread names have no backend) / Ngày gửi ·
 * Hết hạn / Thao tác (Gửi lại + Thu hồi in error colour);
 * mobile cards radius 12 p12. Empty state sits inside the card.
 */
export interface InvitesTableProps {
  invites: Invite[];
  emptyTitle: string;
  busyId: string | null;
  onResend: (invite: Invite) => void;
  onRevoke: (invite: Invite) => void;
}

function grantLabel(invite: Invite): string {
  const count = invite.grantThreadIds?.length ?? 0;
  return count > 0 ? `${count} hội thoại` : '—';
}

function InviteActions({ invite, busyId, onResend, onRevoke }: {
  invite: Invite;
} & Pick<InvitesTableProps, 'busyId' | 'onResend' | 'onRevoke'>) {
  return (
    <span className="flex flex-wrap gap-[var(--space-2)] lg:justify-end">
      <Button
        size="sm" variant="outline"
        disabled={busyId === invite.id}
        aria-label={`Gửi lại lời mời tới ${invite.email}`}
        onClick={() => onResend(invite)}
      >
        Gửi lại
      </Button>
      {invite.status === 'pending' && (
        <Button
          size="sm" variant="destructive-outline"
          disabled={busyId === invite.id}
          aria-label={`Thu hồi lời mời tới ${invite.email}`}
          onClick={() => onRevoke(invite)}
        >
          Thu hồi lời mời
        </Button>
      )}
    </span>
  );
}

export function InvitesTable({
  invites, emptyTitle, busyId, onResend, onRevoke,
}: InvitesTableProps) {
  const meta = (invite: Invite) => (
    <>
      {formatDate(invite.createdAt)} · {invite.status === 'expired' ? 'Đã hết hạn' : 'Hết hạn'}{' '}
      {formatDate(invite.expiresAt)}
      {invite.invitedByName ? ` · mời bởi ${invite.invitedByName}` : ''}
      {invite.mailStatus === 'failed' ? ' · gửi thư lỗi' : ''}
    </>
  );
  return (
    <>
      <div className="hidden overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] lg:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Email được mời</TableHead>
              <TableHead>Vai trò</TableHead>
              <TableHead>Hội thoại được xem</TableHead>
              <TableHead>Ngày gửi · Hết hạn</TableHead>
              <TableHead align="right">Thao tác</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {invites.length === 0 ? (
              <TableEmptyRow colSpan={5}>{emptyTitle}</TableEmptyRow>
            ) : invites.map((invite) => (
              <TableRow key={invite.id} className="hover:bg-[var(--bg-hover)]">
                <TableCell>
                  <span className="flex min-w-0 flex-wrap items-center gap-[var(--space-2)]">
                    <span className="min-w-0 break-all text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] font-medium text-[var(--text-primary)]">
                      {invite.email}
                    </span>
                    <Badge
                      variant={invite.status === 'expired' ? 'destructive' : 'warning'}
                      dot
                    >
                      {invite.status === 'expired' ? 'Hết hạn' : 'Đang chờ'}
                    </Badge>
                  </span>
                </TableCell>
                <TableCell>
                  <Badge variant="neutral">{ROLE_LABELS[invite.role]}</Badge>
                </TableCell>
                <TableCell className="tnum text-[var(--text-secondary)]">
                  {grantLabel(invite)}
                </TableCell>
                <TableCell className="tnum text-[var(--text-secondary)]">
                  {meta(invite)}
                </TableCell>
                <TableCell align="right">
                  <InviteActions
                    invite={invite} busyId={busyId}
                    onResend={onResend} onRevoke={onRevoke}
                  />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <div className="lg:hidden">
        {invites.length === 0 ? (
          <p className="rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-6)] py-[var(--space-8)] text-center text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
            {emptyTitle}
          </p>
        ) : (
          <ul className="flex flex-col gap-[var(--space-2)]">
            {invites.map((invite) => (
              <li
                key={invite.id}
                className="flex min-w-0 flex-col gap-[var(--space-2)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-3)]"
              >
                <p className="flex min-w-0 flex-wrap items-center gap-[var(--space-2)]">
                  <span className="min-w-0 break-all text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)]">
                    {invite.email}
                  </span>
                  <Badge variant="neutral">{ROLE_LABELS[invite.role]}</Badge>
                  <Badge
                    variant={invite.status === 'expired' ? 'destructive' : 'warning'}
                    dot
                  >
                    {invite.status === 'expired' ? 'Hết hạn' : 'Đang chờ'}
                  </Badge>
                </p>
                <p className="tnum text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
                  Hội thoại được xem: {grantLabel(invite)} · {meta(invite)}
                </p>
                <InviteActions
                  invite={invite} busyId={busyId}
                  onResend={onResend} onRevoke={onRevoke}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
