import { Avatar, GroupAvatar } from '@/components/shared/avatar';
import { FilterTabs } from '@/components/shared/conversation';
import { Button } from '@/components/ui/button';
import { Checkbox, Input } from '@/components/ui/input';
import type { IdentityApi, ThreadOption } from '@/lib/identity-api';
import { useThreadPicker, type PickerKind } from './use-thread-picker';
import type { StepUpCoordinator } from './use-step-up-coordinator';

export interface ThreadPickerProps {
  api: IdentityApi;
  /**
   * Shared Members step-up coordinator (the page/dialog that owns
   * it renders the StepUpDialog). Required so picker loads park
   * on that same dialog instead of surfacing step_up_required.
   */
  stepUp: StepUpCoordinator;
  /** Selected threads kept across search/pages (id -> option). */
  selected: Map<string, ThreadOption>;
  onChange: (next: Map<string, ThreadOption>) => void;
  max?: number;
  /** Thread ids already granted (shown disabled, not selectable). */
  disabledIds?: Set<string>;
  required?: boolean;
}

/**
 * Conversation picker for view grants: server search/filter/
 * pagination, selected summary chips, 44px touch rows, keyboard
 * complete (native checkboxes). Selection survives paging/search.
 */
export function ThreadPicker({
  api, stepUp, selected, onChange, max = 50, disabledIds, required,
}: ThreadPickerProps) {
  const picker = useThreadPicker(api, true, stepUp);
  const toggle = (thread: ThreadOption, checked: boolean) => {
    const next = new Map(selected);
    if (checked) {
      if (next.size >= max) return;
      next.set(thread.id, thread);
    } else {
      next.delete(thread.id);
    }
    onChange(next);
  };

  return (
    <fieldset className="flex min-w-0 flex-col gap-[var(--space-2)]">
      <legend className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]">
        Hội thoại được xem{required ? ' (bắt buộc chọn ít nhất một)' : ''}
      </legend>
      <div className="flex flex-wrap items-center gap-[var(--space-2)]">
        <span role="status" className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">
          Đã chọn {selected.size}/{max}
        </span>
        {selected.size > 0 && (
          <Button type="button" size="sm" variant="ghost"
            onClick={() => onChange(new Map())}>
            Xoá chọn
          </Button>
        )}
      </div>
      {selected.size > 0 && (
        <ul aria-label="Hội thoại đã chọn" className="flex flex-wrap gap-[var(--space-1)]">
          {[...selected.values()].map((thread) => (
            <li key={thread.id}>
              <button type="button"
                aria-label={`Bỏ chọn ${thread.title}`}
                onClick={() => toggle(thread, false)}
                className="flex min-h-11 items-center gap-[var(--space-1)] rounded-full bg-[var(--bg-selected)] px-[var(--space-3)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium text-[var(--primary-900)]">
                <span className="max-w-40 truncate">{thread.title}</span>
                <span aria-hidden>×</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Input
        type="search" value={picker.query}
        onChange={(e) => picker.setQuery(e.target.value)}
        placeholder="Tìm theo tên người hoặc nhóm"
        aria-label="Tìm hội thoại"
      />
      <FilterTabs<PickerKind> label="Loại hội thoại" value={picker.kind}
        tabs={[
          { value: 'all', label: 'Tất cả' },
          { value: 'dm', label: 'Trực tiếp' },
          { value: 'group', label: 'Nhóm' },
        ]}
        onChange={picker.setKind} />
      <div className="max-h-64 min-w-0 overflow-y-auto rounded-[var(--radius-md)] border border-[var(--border-default)]">
        {picker.loading && picker.threads.length === 0 ? (
          <p role="status" className="p-[var(--space-3)] text-[var(--text-secondary)]">
            Đang tải hội thoại…
          </p>
        ) : picker.error ? (
          <div className="flex flex-wrap items-center gap-[var(--space-2)] p-[var(--space-3)]">
            <p role="alert" className="text-[var(--status-error)]">{picker.error}</p>
            <Button type="button" size="sm" variant="outline"
              onClick={() => void picker.retry()}>
              Thử lại
            </Button>
          </div>
        ) : picker.threads.length === 0 ? (
          <p className="p-[var(--space-3)] text-[var(--text-secondary)]">
            Không có hội thoại nào khớp.
          </p>
        ) : (
          <ul>
            {picker.threads.map((thread) => {
              const already = disabledIds?.has(thread.id) ?? false;
              const checked = selected.has(thread.id) || already;
              return (
                <li key={thread.id}
                  className="border-b border-[var(--bg-subtle)] last:border-b-0">
                  <label className="flex min-h-11 cursor-pointer items-center gap-[var(--space-3)] px-[var(--space-3)] py-[var(--space-2)] hover:bg-[var(--bg-hover)]">
                    <Checkbox
                      checked={checked} disabled={already}
                      onChange={(e) => toggle(thread, e.target.checked)}
                      aria-label={`Chọn hội thoại ${thread.title}`}
                    />
                    {thread.kind === 'group'
                      ? <GroupAvatar members={thread.members.map((m) => m.displayName ?? m.handle)} memberCount={thread.memberCount} />
                      : <Avatar name={thread.title} size="sm" />}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-[var(--text-primary)]">
                        {thread.title}
                      </span>
                      <span className="block text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">
                        {thread.kind === 'group' ? 'Nhóm' : 'Trực tiếp'} · {thread.memberCount} thành viên
                        {already ? ' · Đã có quyền' : ''}
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {picker.hasMore && (
        <Button type="button" size="sm" variant="outline"
          disabled={picker.loading}
          onClick={() => void picker.loadMore()}>
          {picker.loading ? 'Đang tải…' : `Tải thêm (${picker.threads.length}/${picker.total})`}
        </Button>
      )}
    </fieldset>
  );
}

/** Grant expiry choices shared by invite + manual grant dialogs. */
export const GRANT_EXPIRY_OPTIONS = [
  { value: '30', label: '30 ngày' },
  { value: '90', label: '90 ngày' },
  { value: '365', label: '1 năm' },
] as const;

export function grantExpiryIso(days: string): string {
  return new Date(Date.now() + Number(days) * 24 * 3600 * 1000).toISOString();
}
