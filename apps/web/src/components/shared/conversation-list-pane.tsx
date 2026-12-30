/**
 * Conversation list pane (M1): mode header with the server-total
 * count, metadata search over the loaded list with its scope
 * labelled, segmented kind filter, and conversation rows. No
 * preview/presence/seen; unread only from a real source (kv_).
 */
import type { ReactNode, RefObject, UIEvent } from 'react';
import type { ThreadDto, ViewerMode } from '@kanso-relay/shared';
import type { ThreadKindFilter } from '@/lib/conversation-adapter';
import { threadNameTitle } from '@/lib/display-name';
import { formatDateTimeShort, formatThreadTime } from '@/lib/format';
import { SearchInput } from '@/components/ui/search-input';
import { Tooltip } from '@/components/ui/tooltip';
import {
  ConversationListItem, EmptyState, FilterTabs,
} from './index';

export function ConversationListPane(props: {
  mode: ViewerMode; directLabel: string;
  threads: ThreadDto[];
  /** Server total; null while the requested kind has not loaded. */
  total: number | null;
  kind: ThreadKindFilter; onKind: (kind: ThreadKindFilter) => void;
  query: string; onQuery: (query: string) => void;
  loading: boolean; error: string | null; loaded: boolean;
  selected: string | null; onSelect: (id: string) => void;
  canUnread: boolean; unreadByThread?: Record<string, number>;
  /** Own agent (Messages participant): DM rows show the other. */
  ownAgentId?: string | null;
  /** Own human principal (Messages participant). */
  ownUserId?: string | null;
  listRef: RefObject<HTMLDivElement>;
  onScroll: (e: UIEvent<HTMLDivElement>) => void;
  /** Owner-only new-conversation entry; absent = no button. */
  headerAction?: ReactNode;
}) {
  const {
    mode, directLabel, threads: visibleThreads, total,
    kind, onKind, query, onQuery: setQuery, loading, error, loaded,
    selected, onSelect, canUnread, unreadByThread, listRef, onScroll,
  } = props;
  const hasQuery = query.trim().length > 0;
  const unavailable = total === null && !loading;
  const showAll = () => {
    setQuery('');
    // An empty kind tab cannot recover by clearing the query
    // alone, so fall back to Tất cả as well.
    if (kind !== 'all' && total === 0) onKind('all');
  };
  return (
<section aria-label={`${mode} conversations`}
  className={`min-h-0 flex-col border-r border-[var(--border-default)] bg-[var(--bg-surface)] ${selected ? 'hidden md:flex' : 'flex'}`}>
  <header className="border-b border-[var(--border-default)] px-4 pb-3 pt-4">
    <div className="mb-3 flex items-center justify-between gap-2">
      <div className="hidden md:block">
        <p className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium uppercase tracking-wider text-[var(--text-secondary)]">KANSO RELAY</p>
        <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold tracking-[-0.02em]">
          {mode === 'messages' ? 'Messenger' : 'Monitor'}
        </h1>
      </div>
      {/* Desktop export pill badge; mobile keeps the plain
          count text of its own export (no badge leak, R3). */}
      <span role="status"
        aria-label={unavailable
          ? 'Hội thoại không khả dụng'
          : total === null ? 'Đang tải hội thoại' : `${total} hội thoại`}
        className="hidden h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-[var(--action-primary)] px-2 text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium tabular-nums text-[var(--text-inverse)] md:inline-flex">
        {total ?? '…'}
      </span>
      <span aria-hidden className="shrink-0 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium tabular-nums text-[var(--text-secondary)] md:hidden">
        {unavailable ? '— hội thoại'
          : total === null ? '… hội thoại' : `${total} hội thoại`}
      </span>
    </div>
    {props.headerAction && (
      <div className="mb-3 min-w-0">{props.headerAction}</div>
    )}
    {/* Search scope note lives in the shared tooltip inside
        the field's trailing edge (Owner 2026-12-26), not as a
        standing line under it or a button beside it, so the
        field spans the full column width, balanced with the
        filter tabs below; the scope itself is unchanged. The
        clear button shifts left of the tooltip while typing. */}
    <div className="mb-3">
      <SearchInput hideLabel
        label="Tìm hội thoại theo tên hoặc thành viên"
        placeholder="Tìm hội thoại, agent..."
        value={query} onValueChange={setQuery} className="coarse-touch-target rounded-[var(--radius-sm)] bg-[var(--bg-subtle)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] focus:bg-[var(--bg-surface)] md:min-h-10"
        trailingAction={(
          <Tooltip align="end"
            label="Phạm vi tìm hội thoại"
            content="Tìm theo tên/thành viên trong danh sách đã tải — không tìm nội dung tin nhắn." />
        )} />
    </div>
    <FilterTabs label="Lọc loại hội thoại" value={kind}
      tabs={[
        { value: 'all', label: 'Tất cả' },
        { value: 'dm', label: directLabel },
        { value: 'group', label: 'Nhóm' },
      ]}
      onChange={onKind} />
  </header>
  <div ref={listRef} data-list-scroll onScroll={onScroll}
    aria-busy={loading}
    className="min-h-0 flex-1 overflow-y-auto" role="list">
    {loading && !loaded
      && <p role="status" className="p-4">Đang tải hội thoại…</p>}
    {error
      && <p role="alert" className="p-4 text-[var(--status-error)]">{error}</p>}
    {loaded && visibleThreads.length === 0 && hasQuery && (
      <div className="grid place-items-center gap-2 p-8 text-center">
        <EmptyState title="Không tìm thấy hội thoại phù hợp."
          hint="Tìm theo tên/thành viên trong danh sách đã tải." />
        <button type="button" onClick={showAll}
          className="min-h-11 rounded-[var(--radius-md)] px-3 font-semibold text-[var(--primary-900)] hover:bg-[var(--bg-hover)]">
          Hiện tất cả hội thoại
        </button>
      </div>
    )}
    {loaded && !hasQuery && total === 0 && kind === 'all' && (
      <EmptyState
        title={mode === 'messages'
          ? 'Chưa có hội thoại nào bạn tham gia.'
          : 'Chưa có hội thoại nào được chia sẻ để giám sát.'}
        hint={mode === 'messages'
          ? 'Khi bạn được thêm vào một hội thoại, hội thoại sẽ hiện ở đây.'
          : 'Khi Chủ sở hữu chia sẻ một hội thoại để bạn giám sát, hội thoại sẽ hiện ở đây.'} />
    )}
    {loaded && !hasQuery && total === 0 && kind !== 'all' && (
      <div className="grid place-items-center gap-2 p-8 text-center">
        <EmptyState
          title={kind === 'group'
            ? 'Chưa có hội thoại nhóm nào.'
            : `Chưa có hội thoại ${directLabel.toLowerCase()} nào.`} />
        <button type="button" onClick={() => onKind('all')}
          className="min-h-11 rounded-[var(--radius-md)] px-3 font-semibold text-[var(--primary-900)] hover:bg-[var(--bg-hover)]">
          Hiện tất cả hội thoại
        </button>
      </div>
    )}
    {visibleThreads.map((item) => {
      const heading = threadNameTitle(
        item.members, item.kind, props.ownAgentId, props.ownUserId);
      return (
        <ConversationListItem key={item.id}
          title={heading.name
            || (item.kind === 'dm' ? 'Hội thoại trực tiếp' : 'Hội thoại nhóm')}
          agentTitle={heading.title}
          preview={item.kind === 'dm'
            ? `${directLabel} · ${item.members.length} thành viên`
            : `Nhóm · ${item.members.length} thành viên`}
          group={item.kind === 'group'} members={heading.memberNames}
          memberCount={item.members.length}
          time={formatThreadTime(item.updatedAt)}
          timeLabel={`Cập nhật ${formatDateTimeShort(item.updatedAt)}`}
          unread={canUnread ? (unreadByThread?.[item.id] ?? 0) : 0}
          selected={selected === item.id}
          onSelect={() => onSelect(item.id)} />
      );
    })}
  </div>
</section>
  );
}
