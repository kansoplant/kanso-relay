import { Avatar } from '@/components/shared/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Table, TableBody, TableCell, TableEmptyRow, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { ROLE_LABELS, type Member } from '@/lib/identity-api';
import { avatarToneFor, formatDate, memberStatus } from './visual-helpers';

/**
 * Members list (visual S2, plan mục 1): desktop table inside a
 * radius-12 card (subtle header, cells px16 py12, avatar 36
 * rotating colour, status badge radius 6 with dot, Quản lý
 * button; whole row opens detail), mobile cards radius 12 p12.
 * Phòng ban / đăng nhập gần nhất have no backend — columns are
 * hidden, never faked. Table from lg; cards below (the 240px
 * Settings menu leaves too little width at 768–1023).
 */
export function MembersTable({
  members, emptyTitle, onManage,
}: {
  members: Member[];
  emptyTitle: string;
  onManage: (member: Member) => void;
}) {
  return (
    <>
      <div className="hidden overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] lg:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Thành viên</TableHead>
              <TableHead>Vai trò</TableHead>
              <TableHead>Trạng thái</TableHead>
              <TableHead>Ngày tham gia</TableHead>
              <TableHead align="right">Chi tiết</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {members.length === 0 ? (
              <TableEmptyRow colSpan={5}>{emptyTitle}</TableEmptyRow>
            ) : members.map((member) => {
              const status = memberStatus(member.status);
              return (
                <TableRow
                  key={member.id}
                  onClick={() => onManage(member)}
                  className="cursor-pointer hover:bg-[var(--bg-hover)]"
                >
                  <TableCell>
                    <span className="flex min-w-0 items-center gap-[var(--space-3)]">
                      <Avatar
                        name={member.name || member.email}
                        tone={avatarToneFor(member.id)}
                        className="size-9 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)]"
                      />
                      <span className="min-w-0">
                        <span className="block truncate text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)]">
                          {member.name}
                          {member.isSelf && (
                            <span className="font-normal text-[var(--text-muted)]"> (bạn)</span>
                          )}
                        </span>
                        <span className="block truncate text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
                          {member.email}
                        </span>
                      </span>
                    </span>
                  </TableCell>
                  <TableCell>
                    <Badge variant={member.role === 'owner' ? 'primary' : 'neutral'}>
                      {ROLE_LABELS[member.role]}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Badge variant={status.variant} dot>{status.label}</Badge>
                  </TableCell>
                  <TableCell className="tnum text-[var(--text-secondary)]">
                    {formatDate(member.joinedAt)}
                  </TableCell>
                  <TableCell align="right">
                    <Button
                      size="sm" variant="outline"
                      aria-label={`Chi tiết thành viên ${member.name}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        onManage(member);
                      }}
                    >
                      Quản lý
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <div className="lg:hidden">
        {members.length === 0 ? (
          <p className="rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-6)] py-[var(--space-8)] text-center text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
            {emptyTitle}
          </p>
        ) : (
          <ul className="flex flex-col gap-[var(--space-2)]">
            {members.map((member) => {
              const status = memberStatus(member.status);
              return (
                <li
                  key={member.id}
                  className="flex min-w-0 items-center gap-[var(--space-3)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-3)]"
                >
                  <Avatar
                    name={member.name || member.email}
                    tone={avatarToneFor(member.id)}
                    size="md"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-[var(--space-2)]">
                      <span className="min-w-0 truncate text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)]">
                        {member.name}
                        {member.isSelf && (
                          <span className="font-normal text-[var(--text-muted)]"> (bạn)</span>
                        )}
                      </span>
                      <Badge variant={member.role === 'owner' ? 'primary' : 'neutral'}>
                        {ROLE_LABELS[member.role]}
                      </Badge>
                      <Badge variant={status.variant} dot>{status.label}</Badge>
                    </p>
                    <p className="truncate text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
                      {member.email}
                    </p>
                  </div>
                  <Button
                    size="sm" variant="outline" className="shrink-0"
                    aria-label={`Chi tiết thành viên ${member.name}`}
                    onClick={() => onManage(member)}
                  >
                    Quản lý
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );
}

export type MembersTab = 'members' | 'invites';

/**
 * Members sub-tab (desktop: ruled row, px12 py4 radius 8 buttons
 * with radius-6 count badges) collapsing to a mobile segmented
 * control (subtle track, min-h36, selected surface + shadow).
 * Arrow keys move between tabs; counts are real list lengths.
 */
export function MembersTabs({
  tab, memberCount, inviteCount, onChange,
}: {
  tab: MembersTab;
  memberCount: number;
  inviteCount: number;
  onChange: (tab: MembersTab) => void;
}) {
  const tabs: Array<{ value: MembersTab; label: string; count: number }> = [
    { value: 'members', label: 'Danh sách', count: memberCount },
    { value: 'invites', label: 'Lời mời', count: inviteCount },
  ];
  return (
    <div
      role="tablist"
      aria-label="Thành viên và lời mời"
      className="grid grid-cols-2 gap-[var(--space-1)] rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-[var(--space-1)] lg:flex lg:gap-[var(--space-2)] lg:rounded-none lg:border-0 lg:border-b lg:border-[var(--border-default)] lg:bg-transparent lg:p-0 lg:pb-[var(--space-3)]"
      onKeyDown={(event) => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        event.preventDefault();
        const next = tab === 'members' ? 'invites' : 'members';
        onChange(next);
        document.getElementById(`members-tab-${next}`)?.focus();
      }}
    >
      {tabs.map((item) => {
        const selected = tab === item.value;
        return (
          <button
            key={item.value}
            id={`members-tab-${item.value}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={`members-panel-${item.value}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(item.value)}
            className={`coarse-touch-target inline-flex min-h-9 items-center justify-center gap-[var(--space-2)] rounded-[var(--radius-xs)] px-[var(--space-3)] py-[var(--space-1)] text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] lg:min-h-0 lg:rounded-[var(--radius-sm)] ${
              selected
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-sm)] lg:bg-[var(--bg-selected)] lg:text-[var(--primary-900)] lg:shadow-none'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            {item.label}
            <span className={`tnum rounded-[var(--radius-xs)] px-1.5 py-0.5 text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] ${
              selected
                ? 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] lg:bg-[var(--bg-surface)] lg:text-[var(--primary-900)]'
                : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
            }`}>
              {item.count}
            </span>
          </button>
        );
      })}
    </div>
  );
}
