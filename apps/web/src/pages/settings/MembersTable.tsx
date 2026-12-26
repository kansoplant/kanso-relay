import { Avatar } from '@/components/shared/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Table, TableBody, TableCell, TableEmptyRow, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { ROLE_LABELS, type Member } from '@/lib/identity-api';
import { avatarToneFor, formatDate, memberStatus } from './visual-helpers';

/**
 * Members list (Owner reference 2026-12-26): desktop table inside
 * a radius-12 card (subtle header, avatar 36 rotating colour,
 * pill role/status badges, Quản lý button; whole row opens
 * detail), mobile cards radius 12 p12 — avatar, name with a pill
 * role badge, email, status (green dot when active; a "Bị khóa"
 * badge takes the role badge's place and the role moves after
 * the email, as in the reference), and a ⋮ menu button opening
 * the same detail. Phòng ban / đăng nhập gần nhất / grant expiry
 * have no backend here — never faked. Table from lg; cards below
 * (the 240px Settings menu leaves too little width at 768–1023).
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
                    <Badge
                      variant={member.role === 'owner' ? 'primary' : 'neutral'}
                      className="rounded-[var(--radius-pill)]"
                    >
                      {ROLE_LABELS[member.role]}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Badge variant={status.variant} dot className="rounded-[var(--radius-pill)]">
                      {status.label}
                    </Badge>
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
              const active = status.variant === 'success';
              return (
                <li
                  key={member.id}
                  onClick={() => onManage(member)}
                  className="flex min-w-0 cursor-pointer items-center gap-[var(--space-3)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-3)] transition-colors hover:bg-[var(--bg-hover)]"
                >
                  <Avatar
                    name={member.name || member.email}
                    tone={avatarToneFor(member.id)}
                    size="md"
                    className="size-11"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="flex min-w-0 items-center gap-[var(--space-2)]">
                      <span className="min-w-0 truncate text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)]">
                        {member.name}
                        {member.isSelf && (
                          <span className="font-normal text-[var(--text-muted)]"> (bạn)</span>
                        )}
                      </span>
                      {active ? (
                        <Badge
                          variant={member.role === 'owner' ? 'primary' : 'neutral'}
                          className="shrink-0 rounded-[var(--radius-pill)]"
                        >
                          {ROLE_LABELS[member.role]}
                        </Badge>
                      ) : (
                        <Badge variant={status.variant} dot className="shrink-0 rounded-[var(--radius-pill)]">
                          {status.label}
                        </Badge>
                      )}
                    </p>
                    <p className="flex min-w-0 items-center gap-[var(--space-1)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
                      <span className="min-w-0 truncate">{member.email}</span>
                      {active ? (
                        <span className="sr-only">{status.label}</span>
                      ) : (
                        <span className="shrink-0">· {ROLE_LABELS[member.role]}</span>
                      )}
                    </p>
                  </div>
                  {active && (
                    <span aria-hidden className="size-2 shrink-0 rounded-full bg-[var(--status-success)]" />
                  )}
                  <Button
                    variant="ghost" size="icon"
                    className="shrink-0 rounded-full text-[var(--text-secondary)]"
                    aria-label={`Chi tiết thành viên ${member.name}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onManage(member);
                    }}
                  >
                    <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="currentColor">
                      <circle cx="12" cy="5" r="1.75" />
                      <circle cx="12" cy="12" r="1.75" />
                      <circle cx="12" cy="19" r="1.75" />
                    </svg>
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
 * Members segmented control (Owner reference 2026-12-26):
 * "Thành viên (n) / Lời mời (n)" with real counts on a subtle
 * track, selected segment on the surface with a small shadow.
 * Full width on mobile, capped on desktop so the segments stay
 * readable. Arrow keys move between tabs.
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
    { value: 'members', label: 'Thành viên', count: memberCount },
    { value: 'invites', label: 'Lời mời', count: inviteCount },
  ];
  return (
    <div
      role="tablist"
      aria-label="Thành viên và lời mời"
      className="grid w-full grid-cols-2 gap-[var(--space-1)] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-subtle)] p-[var(--space-1)] lg:max-w-md"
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
            className={`coarse-touch-target inline-flex min-h-10 items-center justify-center gap-[var(--space-1)] rounded-[var(--radius-md)] px-[var(--space-3)] py-[var(--space-1)] text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium transition-[color,background-color,transform] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] lg:active:scale-100 ${
              selected
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-[var(--shadow-sm)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
            }`}
          >
            {item.label}
            <span className="tnum">({item.count})</span>
          </button>
        );
      })}
    </div>
  );
}
