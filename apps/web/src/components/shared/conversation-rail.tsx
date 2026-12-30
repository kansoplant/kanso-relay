import { useState } from 'react';
import type { ActivityEvent, ActivityEventType, MessagePart, ThreadDto } from '@kanso-relay/shared';
import { RailFileRow } from './rail-file-row';
import { RailLinkRow } from './rail-link-row';
import { RailInfo } from './rail-info';
import { ActivityRow, EmptyState, type RailTab } from './right-rail';
import { cn } from '@/lib/utils';

export { compactLinkLabel } from './rail-link-row';

/**
 * M8.5 slice 3 — right-rail content on real data.
 * Info: thread kind, viewer permission, members, created/updated.
 * File tab: file/image parts + links from the authorised messages
 * already loaded for the timeline (at most the loaded 50; content
 * authority stays with the
 * viewer endpoint; admin metadata view passes documents=null).
 * Activity rows come from GET /threads/:id/activity (recorded Relay
 * events only) — never synthesised from message status.
 */
export interface RailDocument {
  key: string;
  kind: 'image' | 'video' | 'file' | 'link';
  sender: string;
  createdAt: string;
  part?: Extract<MessagePart, { type: 'file' | 'image' }>;
  url?: string;
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;

/** Extract documents from authorised viewer messages (newest first). */
export function documentsFromMessages(
  messages: {
    id: string; senderHandle: string | null; senderLabel?: string;
    createdAt: string; parts: MessagePart[];
  }[],
): RailDocument[] {
  const docs: RailDocument[] = [];
  for (const message of messages) {
    message.parts.forEach((part, index) => {
      if (part.type === 'file' || part.type === 'image') {
        const kind = part.type === 'image' ? 'image'
          : part.mimeType.startsWith('video/') ? 'video' : 'file';
        docs.push({
          key: `${message.id}:${index}:${part.assetId}`, kind,
          sender: message.senderLabel
            ?? (message.senderHandle
              ? `@${message.senderHandle}` : 'Người dùng'),
          createdAt: message.createdAt, part,
        });
      } else if (part.type === 'text') {
        for (const url of part.text.match(URL_RE) ?? []) {
          docs.push({
            key: `${message.id}:${index}:${url}`, kind: 'link',
            sender: message.senderLabel
            ?? (message.senderHandle
              ? `@${message.senderHandle}` : 'Người dùng'),
            createdAt: message.createdAt, url,
          });
        }
      }
    });
  }
  return docs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const FILTERS = [
  { value: 'all', label: 'Tất cả' }, { value: 'image', label: 'Hình' },
  { value: 'video', label: 'Video' }, { value: 'file', label: 'File' },
  { value: 'link', label: 'Liên kết' },
] as const;
type DocFilter = (typeof FILTERS)[number]['value'];
const COUNT_UNIT = { all: 'mục', image: 'hình', video: 'video', file: 'file', link: 'liên kết' } as const;
const EMPTY_TITLE = {
  all: 'Chưa có file', image: 'Chưa có hình', video: 'Chưa có video',
  file: 'Chưa có file', link: 'Chưa có liên kết',
} as const;

/**
 * Disposition events are Monitor-only (ADR-0031): strip them for
 * any non-Monitor surface, even if an adapter returns them.
 */
export function activityForMode(
  activity: ActivityEvent[] | null | undefined, monitor: boolean,
) {
  return monitor ? activity : activity?.filter((e) =>
    e.eventType !== 'message.quarantined'
    && e.eventType !== 'message.rejected');
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/**
 * Transport-only Relay event labels (V0 contract): ACK/claim say
 * nothing about reading, accepting work or completion — they only
 * describe message transport. No work-status labels exist here.
 */
export const ACTIVITY_LABEL: Record<ActivityEventType, string> = {
  'message.queued': 'Tin đã vào hàng đợi truyền',
  'message.claimed': 'Tin đã được claim để truyền',
  'message.acked': 'Đã xác nhận truyền tin (ACK)',
  'message.dead_letter': 'Tin vào dead-letter',
  'message.quarantined': 'Tin bị cách ly bởi người nhận',
  'message.rejected': 'Tin bị từ chối bởi người nhận',
  'asset.uploaded': 'File đã tải lên',
  'asset.attached': 'File đã đính kèm',
  'asset.downloaded': 'File đã được tải xuống',
  'grant.issued': 'Đã cấp quyền Monitor',
  'grant.revoked': 'Đã thu hồi quyền Monitor',
  'grant.expired': 'Quyền Monitor đã hết hạn',
  'viewer.opened': 'Đã ghi audit mở Monitor',
  'thread.created': 'Hội thoại đã được tạo',
  'thread.member_added': 'Thành viên đã được thêm',
  'thread.member_removed': 'Thành viên đã bị gỡ',
  'token.issued': 'Token đã được cấp',
  'token.revoked': 'Token đã bị thu hồi',
};

export function ConversationRailContent({ tab, thread, permission, documents, documentsState = 'ready', onDownload, activity, activityState = 'ok', activityError, sideLabels }: {
  tab: RailTab;
  thread: ThreadDto | null;
  /** e.g. 'Tham gia' | 'Chỉ xem · Được cấp Monitor' | 'Metadata only' */
  permission: string;
  /** null = caller has no content authority (admin metadata view). */
  documents: RailDocument[] | null;
  /** Message load state behind `documents`; default ready keeps
   *  the admin metadata (documents=null) surface unchanged. */
  documentsState?: 'loading' | 'ready' | 'error';
  onDownload?: (assetId: string) => Promise<Blob>;
  /** Recorded Relay events for this thread; null/undefined = not loaded. */
  activity?: ActivityEvent[] | null;
  activityState?: 'loading' | 'error' | 'ok';
  activityError?: string;
  /** Trái/Phải per principal key from the timeline rule (R4). */
  sideLabels?: Record<string, 'Trái' | 'Phải'>;
}) {
  const [filter, setFilter] = useState<DocFilter>('all');
  if (!thread) return <EmptyState title="Chưa chọn hội thoại" />;

  if (tab === 'activity') {
    if (activityState === 'loading' && !activity?.length) {
      return <p role="status" className="p-[var(--space-4)] text-[var(--text-secondary)]">Đang tải hoạt động…</p>;
    }
    if (activityState === 'error') {
      return <p role="alert" className="p-[var(--space-4)] text-[var(--status-error)]">
        Không tải được hoạt động{activityError ? ` — ${activityError}` : ''}</p>;
    }
    if (!activity?.length) {
      return <EmptyState title="Chưa có hoạt động"
        hint="Chỉ hiện sự kiện Relay thật; không suy diễn từ tin nhắn." />;
    }
    return (
      <div aria-label="Hoạt động hội thoại" className="px-3 py-3">
        <div className="mb-2 flex items-center justify-between px-2">
          <span className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium uppercase tracking-wider text-[var(--text-secondary)]">Sự kiện Relay</span>
          <span className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] tabular-nums text-[var(--text-muted)]">{activity.length} sự kiện</span>
        </div>
        {activity.map((e) => (
          <ActivityRow key={`${e.eventType}:${e.objectId ?? ''}:${e.actorId}:${e.occurredAt}`}
            event={ACTIVITY_LABEL[e.eventType]} actor={e.actorName} time={formatTime(e.occurredAt)} />
        ))}
      </div>
    );
  }

  if (tab === 'documents') {
    if (documents === null) {
      return <EmptyState title="File cần quyền xem nội dung"
        hint="Phiên admin chỉ xem metadata, không hiện file/link trong hội thoại. Dùng viewer token được cấp quyền để xem File." />;
    }
    if (documentsState === 'loading') {
      return <p role="status" className="p-[var(--space-4)] text-[var(--text-secondary)]">Đang tải file…</p>;
    }
    if (documentsState === 'error') {
      return <p role="alert" className="p-[var(--space-4)] text-[var(--status-error)]">Không tải được file…</p>;
    }
    const shown = documents.filter((d) => filter === 'all' || d.kind === filter);
    return (
      <div className="flex flex-col gap-[var(--space-3)] p-4">
        <div className="flex items-center justify-between">
          <span className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium uppercase tracking-wider text-[var(--text-secondary)]">Tệp đã trao đổi</span>
          <span className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] tabular-nums text-[var(--text-muted)]">{shown.length} {COUNT_UNIT[filter]}</span>
        </div>
        <p className="text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] text-[var(--text-muted)]">
          File trong tối đa 50 tin đã tải gần nhất
        </p>
        <div role="group" aria-label="Lọc file" className="grid grid-cols-5 gap-[var(--space-1)]">
          {FILTERS.map((f) => (
            <button key={f.value} type="button" aria-pressed={filter === f.value}
              onClick={() => setFilter(f.value)}
              className={cn('coarse-touch-target min-h-11 min-w-0 truncate rounded-[var(--radius-pill)] px-1 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium text-[var(--text-secondary)] transition-[color,background-color,transform] active:scale-[0.97] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] md:min-h-8 md:active:scale-100',
                filter === f.value && 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)] shadow-[var(--shadow-sm)] md:shadow-none')}>
              {f.label}
            </button>
          ))}
        </div>
        {shown.length === 0
          ? (
            <div className="grid place-items-center gap-2 text-center">
              <EmptyState title={EMPTY_TITLE[filter]}
                hint="File, hình, video và liên kết trong tối đa 50 tin đã tải gần nhất sẽ hiện ở đây." />
              {filter !== 'all' && (
                <button type="button" onClick={() => setFilter('all')}
                  className="min-h-11 rounded-[var(--radius-md)] px-3 font-semibold text-[var(--primary-900)] hover:bg-[var(--bg-hover)]">
                  Hiện tất cả
                </button>
              )}
            </div>
          )
          : (
            <ul className="flex flex-col gap-[var(--space-3)]">
              {shown.map((doc) => (
                <li key={doc.key} className="rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3 hover:bg-[var(--bg-hover)]">
                  {doc.part && onDownload
                    ? <RailFileRow key={`${thread.id}:${doc.key}`} part={doc.part}
                        sender={doc.sender} time={formatTime(doc.createdAt)}
                        onDownload={onDownload} />
                    : doc.url
                      ? <RailLinkRow url={doc.url} sender={doc.sender}
                          createdAt={doc.createdAt} />
                      : <span className="font-medium">{doc.part?.filename}</span>}
                </li>
              ))}
            </ul>
          )}
      </div>
    );
  }

  return <RailInfo thread={thread} permission={permission} formatTime={formatTime} sideLabels={sideLabels} />;
}
