import type { ThreadDto } from '@kanso-relay/shared';
import { AgentNameTitle } from './agent-name';
import { Avatar, GroupAvatar } from './avatar';
import {
  agentNameParts, memberLabelList, memberLabels,
  memberPrincipalKey,
} from '@/lib/display-name';

/**
 * Rail Thông tin tab (desktop export regions): centred identity
 * block, permission pill, THÀNH VIÊN (n) with Trái/Phải from
 * the timeline alignment rule (conversation-side, never member
 * index), then label–value detail rows. Only real fields —
 * no presence, no grant number/expiry without a source.
 */
export function RailInfo({ thread, permission, formatTime, sideLabels }: {
  thread: ThreadDto; permission: string;
  formatTime: (iso: string) => string;
  /** Principal key -> Trái/Phải; absent = no label. */
  sideLabels?: Record<string, 'Trái' | 'Phải'>;
}) {
  const names = memberLabelList(thread.members);
  const labels = memberLabels(thread.members);
  const direct = thread.kind !== 'group';
  return (
    <div className="flex flex-col gap-5 p-5">
      <div className="flex flex-col items-center border-b border-[var(--border-default)] pb-4 text-center">
        <span className="mb-3">
          {names.length > 1
            ? <GroupAvatar members={names} memberCount={names.length} size="lg" hideCount={direct} stacked={2} />
            : <Avatar name={names[0] ?? 'Conversation'} size="lg" />}
        </span>
        <p className="text-[length:var(--text-headline)] leading-[var(--leading-headline)] font-semibold tracking-[-0.01em] text-[var(--text-primary)] [overflow-wrap:anywhere]">
          {names.join(', ') || 'Conversation'}
        </p>
        <p className="mt-1 text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
          {direct ? `Hội thoại trực tiếp giữa ${names.length} thành viên` : `Nhóm · ${names.length} thành viên`}
        </p>
        <span className="mt-2 inline-flex items-center gap-1 rounded-[var(--radius-xs)] bg-[var(--status-success-bg)] px-2 py-1 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium text-[var(--primary-900)]">
          <span aria-hidden className="size-1.5 rounded-full bg-[var(--status-success)]" />
          Quyền: {permission}
        </span>
      </div>
      <section aria-label="Thành viên">
        <h4 className="mb-3 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
          Thành viên ({thread.members.length})
        </h4>
        <ul className="flex flex-col gap-3">
          {thread.members.map((member) => (
            <li key={member.id} className="flex items-center justify-between gap-3">
              <span className="flex min-w-0 items-center gap-3">
                <Avatar name={labels.get(memberPrincipalKey(member))
                  ?? 'Người dùng'} />
                <AgentNameTitle size="compact" className="min-w-0 flex-1"
                  name={labels.get(memberPrincipalKey(member))
                    ?? 'Người dùng'}
                  title={agentNameParts(
                    member.principal?.displayName
                      ?? member.agentDisplayName,
                    member.principal?.title
                      ?? member.agentTitle).title ?? undefined}
                  meta={`${member.principal?.handle
                    && member.principal?.displayName
                    ? `@${member.principal.handle} · `
                    : member.principal?.kind === 'human'
                      ? 'Người dùng · ' : ''}tham gia ${formatTime(member.joinedAt)}`} />
              </span>
              {(sideLabels?.[memberPrincipalKey(member)]
                ?? (member.agentId
                  ? sideLabels?.[member.agentId] : undefined)) && (
                <span className="shrink-0 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium text-[var(--text-secondary)]">
                  {sideLabels?.[memberPrincipalKey(member)]
                    ?? (member.agentId
                      ? sideLabels?.[member.agentId] : undefined)}
                </span>
              )}
            </li>
          ))}
        </ul>
      </section>
      <dl className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-4">
        <div className="flex items-center justify-between gap-3">
          <dt className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">Khởi tạo</dt>
          <dd className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium tabular-nums text-[var(--text-primary)]">{formatTime(thread.createdAt)}</dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">Cập nhật cuối</dt>
          <dd className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium tabular-nums text-[var(--text-primary)]">{formatTime(thread.updatedAt)}</dd>
        </div>
      </dl>
    </div>
  );
}
