import { useState } from 'react';
import type { ActivityEvent, ActivityEventType, MessagePart, ThreadDto } from '@kanso-relay/shared';
import { Avatar, GroupAvatar } from './avatar';
import { RailFileRow } from './rail-file-row';
import { memberLabelList, memberLabels } from '@/lib/display-name';
import { ActivityRow, EmptyState, type RailTab } from './right-rail';
import { cn } from '@/lib/utils';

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
    id: string; senderHandle: string; senderLabel?: string;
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
          sender: message.senderLabel ?? `@${message.senderHandle}`,
          createdAt: message.createdAt, part,
        });
      } else if (part.type === 'text') {
        for (const url of part.text.match(URL_RE) ?? []) {
          docs.push({
            key: `${message.id}:${index}:${url}`, kind: 'link',
            sender: message.senderLabel ?? `@${message.senderHandle}`,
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
const KIND_LABEL = { image: 'Hình', video: 'Video', file: 'File', link: 'Liên kết' } as const;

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

export function ConversationRailContent({ tab, thread, permission, documents, onDownload, activity, activityState = 'ok', activityError }: {
  tab: RailTab;
  thread: ThreadDto | null;
  /** e.g. 'Tham gia' | 'Chỉ xem · Được cấp Monitor' | 'Metadata only' */
  permission: string;
  /** null = caller has no content authority (admin metadata view). */
  documents: RailDocument[] | null;
  onDownload?: (assetId: string) => Promise<Blob>;
  /** Recorded Relay events for this thread; null/undefined = not loaded. */
  activity?: ActivityEvent[] | null;
  activityState?: 'loading' | 'error' | 'ok';
  activityError?: string;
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
      <div aria-label="Hoạt động hội thoại">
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
    const shown = documents.filter((d) => filter === 'all' || d.kind === filter);
    return (
      <div className="flex flex-col gap-[var(--space-3)]">
        <p className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
          File trong tối đa 50 tin đã tải gần nhất
        </p>
        <div role="group" aria-label="Lọc file" className="flex flex-wrap gap-[var(--space-1)]">
          {FILTERS.map((f) => (
            <button key={f.value} type="button" aria-pressed={filter === f.value}
              onClick={() => setFilter(f.value)}
              className={cn('min-h-11 rounded-full px-[var(--space-3)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]',
                filter === f.value && 'bg-[var(--bg-selected)] font-semibold text-[var(--primary-900)]')}>
              {f.label}
            </button>
          ))}
        </div>
        {shown.length === 0
          ? <EmptyState title="Chưa có file" hint="File, hình, video và liên kết trong tối đa 50 tin đã tải sẽ hiện ở đây." />
          : (
            <ul className="flex flex-col">
              {shown.map((doc) => (
                <li key={doc.key} className="border-b border-[var(--bg-subtle)] py-[var(--space-2)]">
                  {doc.part && onDownload
                    ? <RailFileRow key={`${thread.id}:${doc.key}`} part={doc.part}
                        sender={doc.sender} time={formatTime(doc.createdAt)}
                        onDownload={onDownload} />
                    : doc.url
                      ? <>
                          <a href={doc.url} target="_blank" rel="noreferrer"
                            className="block min-h-11 break-all font-medium text-[var(--primary-900)] underline">{doc.url}</a>
                          <small className="block text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
                            {KIND_LABEL[doc.kind]} · {doc.sender} · {formatTime(doc.createdAt)}
                          </small>
                        </>
                      : <span className="font-medium">{doc.part?.filename}</span>}
                </li>
              ))}
            </ul>
          )}
      </div>
    );
  }

  const names = memberLabelList(thread.members);
  const labels = memberLabels(thread.members);
  return (
    <div className="flex flex-col gap-[var(--space-4)]">
      <div className="flex items-center gap-[var(--space-3)]">
        {thread.kind === 'group'
          ? <GroupAvatar members={names} memberCount={names.length} />
          : <Avatar name={names[0] ?? 'Conversation'} />}
        <span className="min-w-0">
          <strong className="block truncate">{names.join(', ') || 'Conversation'}</strong>
          <small className="text-[var(--text-muted)]">
            {thread.kind === 'group' ? 'Nhóm' : 'Cá nhân'} · {names.length} thành viên
          </small>
        </span>
      </div>
      <dl className="flex flex-col gap-[var(--space-2)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)]">
        <div><dt className="text-[var(--text-muted)]">Quyền của bạn</dt><dd className="font-medium">{permission}</dd></div>
        <div><dt className="text-[var(--text-muted)]">Tạo lúc</dt><dd>{formatTime(thread.createdAt)}</dd></div>
        <div><dt className="text-[var(--text-muted)]">Cập nhật</dt><dd>{formatTime(thread.updatedAt)}</dd></div>
      </dl>
      <ul aria-label="Thành viên" className="flex flex-col gap-[var(--space-3)]">
        {thread.members.map((member) => (
          <li key={member.id} className="flex items-center gap-[var(--space-3)]">
            <Avatar name={labels.get(member.agentId) ?? member.agentHandle} size="sm" />
            <span className="min-w-0">
              <strong className="block truncate">{labels.get(member.agentId) ?? member.agentHandle}</strong>
              <small className="text-[var(--text-muted)]">
                {member.agentDisplayName ? `@${member.agentHandle} · ` : ''}Agent · tham gia {formatTime(member.joinedAt)}
              </small>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
