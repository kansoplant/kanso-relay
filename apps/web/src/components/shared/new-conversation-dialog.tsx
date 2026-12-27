/**
 * New-conversation member picker (human-chat v0.1,
 * Owner-only): search + multi-select over the complete
 * agent list. One agent = DM, several = group. Presentation
 * is the shared AccessibleDialog contract — centred modal
 * on sm+, bottom sheet below sm — with the shared
 * AgentNameTitle rows (name main line, job title small
 * below), native checkboxes and removable selection chips,
 * the same picker pattern as Settings ThreadPicker. All
 * loading/search/selection logic lives in use-agent-picker
 * (ES-22); this component only displays.
 */
import { useRef } from 'react';
import type { ThreadDto } from '@kanso-relay/shared';
import { AccessibleDialog } from '@/components/AccessibleDialog';
import { Button } from '@/components/ui/button';
import { RemovableChip } from '@/components/ui/chip';
import { Checkbox } from '@/components/ui/input';
import { SearchInput } from '@/components/ui/search-input';
import type {
  OwnerNewConversationManager,
} from '@/lib/conversation-adapter';
import { cn } from '@/lib/utils';
import { AgentNameTitle } from './agent-name';
import { Avatar } from './avatar';
import { EmptyState } from './right-rail';
import {
  pickerAgentName, pickerAgentTitle, useAgentPicker,
} from './use-agent-picker';

export function NewConversationDialog(props: {
  manager: OwnerNewConversationManager;
  onClose: () => void;
  onCreated: (thread: ThreadDto) => void;
}) {
  const picker = useAgentPicker(props.manager);
  const searchRef = useRef<HTMLInputElement>(null);
  const selectedCount = picker.selectedAgents.length;
  const summary = selectedCount === 0
    ? 'Chưa chọn agent nào'
    : selectedCount === 1
      ? '1 agent · Cuộc trò chuyện trực tiếp'
      : `${selectedCount} agent · Nhóm`;

  const submit = async () => {
    const thread = await picker.create();
    if (thread) props.onCreated(thread);
  };

  return (
    <AccessibleDialog open structured size="form"
      title="Cuộc trò chuyện mới"
      description="Chọn 1 agent để nhắn trực tiếp, hoặc nhiều agent để tạo nhóm."
      onClose={() => { if (!picker.creating) props.onClose(); }}
      initialFocusRef={searchRef}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="min-w-0 shrink-0 px-[var(--space-5)] pt-[var(--space-4)]">
          <SearchInput ref={searchRef} hideLabel
            label="Tìm agent theo tên, handle hoặc chức danh"
            placeholder="Tìm theo tên, handle, chức danh…"
            value={picker.query}
            onValueChange={picker.setQuery}
            className="coarse-touch-target min-h-11 rounded-[var(--radius-sm)] bg-[var(--bg-subtle)] md:min-h-10" />
          <p role="status"
            className="mt-[var(--space-2)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">
            {summary}
            {picker.atSelectionLimit
              && ' · Đã chọn tối đa 50 agent'}
          </p>
          {selectedCount > 0 && (
            <ul aria-label="Agent đã chọn"
              className="mt-[var(--space-2)] flex max-h-24 min-w-0 flex-wrap gap-[var(--space-1)] overflow-y-auto">
              {picker.selectedAgents.map((agent) => (
                <li key={agent.id} className="min-w-0 max-w-full">
                  <RemovableChip
                    removeLabel={`Bỏ chọn ${pickerAgentName(agent)}`}
                    onRemove={() => picker.toggle(agent)}
                    className="max-w-full">
                    {pickerAgentName(agent)}
                  </RemovableChip>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto px-[var(--space-5)] py-[var(--space-3)]">
          {picker.status === 'loading' && (
            <p role="status" className="py-[var(--space-4)] text-[var(--text-secondary)]">
              Đang tải danh sách agent…
            </p>
          )}
          {picker.status === 'error' && (
            <div className="flex min-w-0 flex-col items-start gap-[var(--space-3)] py-[var(--space-4)]">
              <p role="alert" className="min-w-0 text-[var(--status-error)]">
                {picker.loadError}
              </p>
              <Button type="button" variant="outline"
                className="min-h-11 md:min-h-10"
                onClick={() => void picker.retryLoad()}>
                Thử tải lại
              </Button>
            </div>
          )}
          {picker.status === 'ready' && !picker.hasActiveAgents && (
            <EmptyState title="Chưa có agent đang hoạt động để chọn."
              hint="Agent đang tạm ngưng không xuất hiện trong danh sách chọn." />
          )}
          {picker.status === 'ready' && picker.hasActiveAgents
            && picker.visibleAgents.length === 0 && (
            <div className="grid place-items-center gap-2 py-[var(--space-4)] text-center">
              <EmptyState title="Không tìm thấy agent phù hợp."
                hint="Tìm theo tên hiển thị, handle hoặc chức danh trong toàn bộ danh sách agent." />
              <button type="button"
                onClick={() => picker.setQuery('')}
                className="coarse-touch-target min-h-11 rounded-[var(--radius-md)] px-3 font-semibold text-[var(--primary-900)] hover:bg-[var(--bg-hover)]">
                Hiện tất cả agent
              </button>
            </div>
          )}
          {picker.status === 'ready'
            && picker.visibleAgents.length > 0 && (
            <ul aria-label="Chọn agent"
              className="flex min-w-0 flex-col gap-[var(--space-1)]">
              {picker.visibleAgents.map((agent) => {
                const name = pickerAgentName(agent);
                const checked =
                  picker.selectedIds.includes(agent.id);
                return (
                  <li key={agent.id} className="min-w-0">
                    <label className={cn(
                      'flex min-h-11 min-w-0 cursor-pointer items-center gap-[var(--space-3)] rounded-[var(--radius-md)] border px-[var(--space-3)] py-[var(--space-2)] [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)]',
                      checked
                        ? 'border-[var(--border-focus)] bg-[var(--bg-selected)]'
                        : 'border-transparent',
                    )}>
                      <Checkbox checked={checked}
                        onChange={() => picker.toggle(agent)}
                        aria-label={`Chọn ${name}`} />
                      <Avatar name={name} size="sm" />
                      <AgentNameTitle name={name}
                        title={pickerAgentTitle(agent) ?? undefined}
                        meta={`@${agent.handle}`}
                        className="min-w-0 flex-1" />
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {picker.createError && (
          <p role="alert"
            className="mx-[var(--space-5)] mb-[var(--space-3)] min-w-0 rounded-[var(--radius-sm)] border border-[var(--status-error)] px-3 py-2 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--status-error)]">
            {picker.createError}
          </p>
        )}
        <footer className="flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-[var(--space-2)] border-t border-[var(--border-default)] px-[var(--space-5)] py-[var(--space-4)]">
          <Button type="button" variant="outline"
            className="min-h-11 min-w-0 flex-1 sm:flex-none md:min-h-10"
            disabled={picker.creating}
            onClick={props.onClose}>
            Hủy
          </Button>
          <Button type="button"
            className="min-h-11 min-w-0 flex-1 sm:flex-none md:min-h-10"
            disabled={!picker.canCreate}
            onClick={() => void submit()}>
            {picker.creating ? 'Đang tạo…' : 'Tạo cuộc trò chuyện'}
          </Button>
        </footer>
      </div>
    </AccessibleDialog>
  );
}
