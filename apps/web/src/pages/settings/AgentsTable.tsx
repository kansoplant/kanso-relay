import { Avatar } from '@/components/shared/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Table, TableBody, TableCell, TableEmptyRow, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import type { SettingsAgent } from '@/lib/identity-api';
import { avatarToneFor } from './visual-helpers';

/**
 * Agent list (visual S2, plan mục 2): desktop table in a
 * radius-12 card (avatar 36, name + mono handle, status badge
 * radius 6 with dot, actions), mobile cards radius 12 p16 in
 * two tiers. Mô tả/phòng ban/số mã/hoạt động gần nhất have no
 * backend — hidden, and no token rotate/revoke or masked-code
 * copy on the card: token actions live in the detail panel
 * below the list (existing per-agent token API, no N+1).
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

function StatusBadge({ agent }: { agent: SettingsAgent }) {
  return (
    <Badge variant={agent.status === 'active' ? 'success' : 'warning'} dot>
      {agent.status === 'active' ? 'Đang hoạt động' : 'Đã tạm ngưng'}
    </Badge>
  );
}

function AgentActions({
  agent, busyId, onDetail, onSuspend, onReactivate,
}: { agent: SettingsAgent } & Omit<AgentsTableProps, 'agents' | 'emptyTitle' | 'selectedId'>) {
  return (
    <span className="flex flex-wrap gap-[var(--space-2)] lg:justify-end">
      <Button
        size="sm" variant="outline"
        aria-label={`Chi tiết agent ${agent.handle}`}
        onClick={(event) => {
          event.stopPropagation();
          onDetail(agent);
        }}
      >
        Chi tiết & mã
      </Button>
      {agent.status === 'active' ? (
        <Button
          size="sm" variant="outline"
          disabled={busyId !== null}
          aria-label={`Tạm ngưng agent ${agent.handle}`}
          onClick={(event) => {
            event.stopPropagation();
            onSuspend(agent);
          }}
        >
          Tạm ngưng
        </Button>
      ) : (
        <Button
          size="sm" variant="outline"
          disabled={busyId !== null}
          aria-label={`Kích hoạt lại agent ${agent.handle}`}
          onClick={(event) => {
            event.stopPropagation();
            onReactivate(agent);
          }}
        >
          Kích hoạt lại
        </Button>
      )}
    </span>
  );
}

export function AgentsTable({
  agents, emptyTitle, busyId, selectedId, onDetail, onSuspend, onReactivate,
}: AgentsTableProps) {
  const actions = { busyId, onDetail, onSuspend, onReactivate };
  return (
    <>
      <div className="hidden overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] lg:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Agent</TableHead>
              <TableHead>Trạng thái</TableHead>
              <TableHead align="right">Thao tác</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {agents.length === 0 ? (
              <TableEmptyRow colSpan={3}>{emptyTitle}</TableEmptyRow>
            ) : agents.map((agent) => (
              <TableRow
                key={agent.id}
                onClick={() => onDetail(agent)}
                className={`cursor-pointer hover:bg-[var(--bg-hover)] ${
                  agent.id === selectedId ? 'bg-[var(--bg-selected)]' : ''
                }`}
              >
                <TableCell>
                  <span className="flex min-w-0 items-center gap-[var(--space-3)]">
                    <Avatar
                      name={agent.displayName ?? agent.handle}
                      tone={avatarToneFor(agent.id)}
                      className="size-9 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)]"
                    />
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-[var(--space-2)]">
                      <span className="truncate text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)]">
                        {agent.displayName ?? agent.handle}
                      </span>
                      <span className="truncate font-mono text-[length:var(--text-mono-sm)] leading-[var(--leading-mono-sm)] text-[var(--text-secondary)]">
                        {agent.handle}
                      </span>
                    </span>
                  </span>
                </TableCell>
                <TableCell><StatusBadge agent={agent} /></TableCell>
                <TableCell align="right">
                  <AgentActions agent={agent} {...actions} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <div className="lg:hidden">
        {agents.length === 0 ? (
          <p className="rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-6)] py-[var(--space-8)] text-center text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
            {emptyTitle}
          </p>
        ) : (
          <ul className="flex flex-col gap-[var(--space-2)]">
            {agents.map((agent) => (
              <li
                key={agent.id}
                className={`flex min-w-0 flex-col gap-[var(--space-3)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)] ${
                  agent.id === selectedId ? 'bg-[var(--bg-selected)]' : ''
                }`}
              >
                <div className="flex min-w-0 items-center gap-[var(--space-3)]">
                  <Avatar
                    name={agent.displayName ?? agent.handle}
                    tone={avatarToneFor(agent.id)}
                    className="size-9 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)]"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)]">
                      {agent.displayName ?? agent.handle}
                    </p>
                    <p className="truncate font-mono text-[length:var(--text-mono-sm)] leading-[var(--leading-mono-sm)] text-[var(--text-secondary)]">
                      {agent.handle}
                    </p>
                  </div>
                  <StatusBadge agent={agent} />
                </div>
                <AgentActions agent={agent} {...actions} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}
