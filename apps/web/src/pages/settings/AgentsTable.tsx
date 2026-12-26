import { Avatar } from '@/components/shared/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { agentNameParts } from '@/lib/display-name';
import type { SettingsAgent } from '@/lib/identity-api';
import { avatarToneFor } from './visual-helpers';

/**
 * Agent cards (Owner mock 2026-12-26, replacing the desktop
 * table + two-tier mobile cards): one card per agent at every
 * width — avatar, name with a pill status badge beside it,
 * `@handle · số mã` subline (job title kept after the count so
 * it never widens the name line), and two square icon actions:
 * tạm ngưng / kích hoạt lại (pause/play) and chi tiết (ⓘ),
 * which opens the token detail where codes are issued, rotated
 * and revoked. The count is the server's `activeTokenCount`
 * (not revoked, not expired); while the agent is suspended the
 * same codes read as temporarily locked.
 */
export interface AgentsTableProps {
  agents: SettingsAgent[];
  emptyTitle: string;
  busyId: string | null;
  selectedId: string | null;
  onDetail: (agent: SettingsAgent) => void;
  onSuspend: (agent: SettingsAgent) => void;
  onReactivate: (agent: SettingsAgent) => void;
}

export function agentCodeLabel(agent: SettingsAgent): string {
  if (agent.activeTokenCount === 0) return 'Chưa có mã';
  return agent.status === 'active'
    ? `${agent.activeTokenCount} mã hiệu lực`
    : `${agent.activeTokenCount} mã tạm khóa`;
}

const iconBtnCls =
  'size-11 shrink-0 rounded-[var(--radius-md)] md:rounded-[var(--radius-md)]';

function PauseIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round">
      <path d="M9 5v14M15 5v14" />
    </svg>
  );
}

function PlayIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="m8 5 11 7-11 7z" />
    </svg>
  );
}

function InfoIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5" />
      <circle cx="12" cy="8" r="0.5" fill="currentColor" />
    </svg>
  );
}

function AgentCard({
  agent, busyId, selected, onDetail, onSuspend, onReactivate,
}: {
  agent: SettingsAgent;
  busyId: string | null;
  selected: boolean;
} & Pick<AgentsTableProps, 'onDetail' | 'onSuspend' | 'onReactivate'>) {
  const { name, title } = agentNameParts(agent.displayName, agent.title);
  const displayName = name ?? agent.handle;
  const subline = `@${agent.handle} · ${agentCodeLabel(agent)}`
    + (title ? ` · ${title}` : '');
  const active = agent.status === 'active';
  return (
    <li
      onClick={() => onDetail(agent)}
      className={`flex min-w-0 cursor-pointer items-center gap-[var(--space-3)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-3)] hover:bg-[var(--bg-hover)] ${
        selected ? 'bg-[var(--bg-selected)]' : ''
      }`}
    >
      <Avatar
        name={displayName}
        tone={avatarToneFor(agent.id)}
        className="size-11 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)]"
      />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 flex-wrap items-center gap-x-[var(--space-2)] gap-y-1">
          <strong className="min-w-0 truncate text-[length:var(--text-title-sm)] leading-[var(--leading-title-sm)] font-semibold text-[var(--text-primary)]">
            {displayName}
          </strong>
          <Badge
            variant={active ? 'success' : 'warning'}
            dot
            className="shrink-0 rounded-[var(--radius-pill)]"
          >
            {active ? 'Hoạt động' : 'Tạm ngưng'}
          </Badge>
        </span>
        <span
          title={subline}
          className="mt-0.5 block truncate text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]"
        >
          {subline}
        </span>
      </span>
      {active ? (
        <Button
          size="icon" variant="outline" className={iconBtnCls}
          disabled={busyId !== null}
          title="Tạm ngưng"
          aria-label={`Tạm ngưng agent ${agent.handle}`}
          onClick={(event) => {
            event.stopPropagation();
            onSuspend(agent);
          }}
        >
          <PauseIcon />
        </Button>
      ) : (
        <Button
          size="icon" variant="outline" className={iconBtnCls}
          disabled={busyId !== null}
          title="Kích hoạt lại"
          aria-label={`Kích hoạt lại agent ${agent.handle}`}
          onClick={(event) => {
            event.stopPropagation();
            onReactivate(agent);
          }}
        >
          <PlayIcon />
        </Button>
      )}
      <Button
        size="icon" variant="outline" className={iconBtnCls}
        title="Chi tiết & mã"
        aria-label={`Chi tiết agent ${agent.handle}`}
        onClick={(event) => {
          event.stopPropagation();
          onDetail(agent);
        }}
      >
        <InfoIcon />
      </Button>
    </li>
  );
}

export function AgentsTable({
  agents, emptyTitle, busyId, selectedId, onDetail, onSuspend, onReactivate,
}: AgentsTableProps) {
  if (agents.length === 0) {
    return (
      <p className="rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-6)] py-[var(--space-8)] text-center text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
        {emptyTitle}
      </p>
    );
  }
  return (
    <ul
      aria-label="Danh sách agent"
      className="grid gap-[var(--space-2)] lg:grid-cols-2 2xl:grid-cols-3"
    >
      {agents.map((agent) => (
        <AgentCard
          key={agent.id}
          agent={agent}
          busyId={busyId}
          selected={agent.id === selectedId}
          onDetail={onDetail}
          onSuspend={onSuspend}
          onReactivate={onReactivate}
        />
      ))}
    </ul>
  );
}
