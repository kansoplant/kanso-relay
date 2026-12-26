import { AccessibleDialog } from '@/components/AccessibleDialog';
import { Avatar } from '@/components/shared/avatar';
import { Button } from '@/components/ui/button';
import { agentNameParts } from '@/lib/display-name';
import type { SettingsAgent } from '@/lib/identity-api';
import { agentCodeLabel } from './AgentsTable';
import { avatarToneFor } from './visual-helpers';

/**
 * Header "+ Cấp mã" entry (Owner mock 2026-12-26): a code is
 * always issued for one agent, so the button first asks which
 * agent, then opens that agent's token detail where "Cấp mã
 * mới" issues it (step-up + one-time plaintext stay there).
 * Lists the already-loaded agents only — no extra API call;
 * "Tải thêm agent" on the page widens the loaded set.
 */
export interface IssueCodePickerDialogProps {
  open: boolean;
  agents: SettingsAgent[];
  onClose: () => void;
  onPick: (agent: SettingsAgent) => void;
  onCreate: () => void;
}

export function IssueCodePickerDialog({
  open, agents, onClose, onPick, onCreate,
}: IssueCodePickerDialogProps) {
  return (
    <AccessibleDialog
      open={open}
      size="form"
      title="Cấp mã truy cập"
      description="Chọn agent để mở màn chi tiết mã của agent đó, rồi bấm “Cấp mã mới”."
      onClose={onClose}
    >
      {agents.length === 0 ? (
        <div className="flex flex-col items-start gap-[var(--space-3)]">
          <p className="text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
            Chưa có agent nào để cấp mã. Tạo agent đầu tiên trước,
            rồi cấp mã truy cập cho agent đó.
          </p>
          <Button onClick={onCreate}>Tạo agent</Button>
        </div>
      ) : (
        <ul aria-label="Chọn agent để cấp mã" className="flex flex-col gap-[var(--space-2)]">
          {agents.map((agent) => {
            const { name } = agentNameParts(agent.displayName, agent.title);
            const displayName = name ?? agent.handle;
            return (
              <li key={agent.id}>
                <button
                  type="button"
                  aria-label={`Cấp mã cho agent ${agent.handle}`}
                  onClick={() => onPick(agent)}
                  className="flex min-h-11 w-full min-w-0 items-center gap-[var(--space-3)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-3)] text-left hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
                >
                  <Avatar
                    name={displayName}
                    tone={avatarToneFor(agent.id)}
                    className="size-10 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)]"
                  />
                  <span className="min-w-0 flex-1">
                    <strong className="block truncate text-[length:var(--text-title-sm)] leading-[var(--leading-title-sm)] font-semibold text-[var(--text-primary)]">
                      {displayName}
                    </strong>
                    <span className="block truncate text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
                      @{agent.handle} · {agentCodeLabel(agent)}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </AccessibleDialog>
  );
}
