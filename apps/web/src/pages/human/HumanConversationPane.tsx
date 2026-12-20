/**
 * Read-only conversation pane for human Messages/Monitor
 * (Slice 4): shared bubbles/attachment cards, honest read-only
 * footer (sending is Slice 5; Monitor never sends).
 */
import type { ViewerConversationDto, ViewerMode } from '@kanso-relay/shared';
import { EmptyState, MessageBubble } from '@/components/shared';
import { AttachmentCard } from '@/components/shared/attachment-card';
import { memberLabelList, senderLabel } from '@/lib/display-name';
import type { HumanSessionApi } from '@/lib/human-session-api';

export function HumanConversationPane({
  mode,
  selected,
  conversation,
  error,
  api,
  onBack,
}: {
  mode: ViewerMode;
  selected: string | null;
  conversation: ViewerConversationDto | null;
  error: string | null;
  api: HumanSessionApi;
  onBack: () => void;
}) {
  const members = conversation?.thread.members ?? [];
  return (
    <section
      aria-label="Conversation"
      className={`min-h-0 flex-col bg-[var(--bg-canvas)] ${selected ? 'flex' : 'hidden lg:flex'}`}
    >
      {selected ? (
        <>
          <header className="flex items-center gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3">
            <button
              type="button"
              onClick={onBack}
              className="min-h-11 rounded-[var(--radius-md)] px-2 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] lg:hidden"
            >
              ← Danh sách
            </button>
            <div className="min-w-0">
              <h2 className="truncate font-semibold">
                {memberLabelList(members).join(', ') || 'Hội thoại'}
              </h2>
              <p className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
                {mode === 'monitor' ? 'Monitor · Chỉ xem' : 'Messages · Chỉ xem'}
                {` · ${members.length} thành viên`}
              </p>
            </div>
          </header>
          <div aria-live="polite" className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
            {!conversation && !error && <p role="status">Đang tải tin nhắn…</p>}
            {conversation?.messages.data.map((message) => (
              <MessageBubble
                key={message.id}
                sender={senderLabel(message, members)}
                time={new Date(message.createdAt).toLocaleString()}
                side="left"
              >
                {message.contentError
                  ? <span>Nội dung tin nhắn không khả dụng.</span>
                  : message.parts.map((part, index) => (
                    part.type === 'text'
                      ? <p key={index}>{part.text}</p>
                      : part.type === 'data'
                        ? (
                          <pre key={index}>
                            {JSON.stringify(part.data, null, 2)}
                          </pre>
                        )
                        : (
                          <AttachmentCard
                            key={`${selected}:${message.id}:${index}`}
                            part={part}
                            onDownload={(id) => api.downloadHumanAsset(id)}
                          />
                        )
                  ))}
              </MessageBubble>
            ))}
            {conversation && conversation.messages.data.length === 0 && (
              <EmptyState title="Hội thoại chưa có tin nhắn." />
            )}
          </div>
          <footer className="border-t border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-center text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
            {mode === 'monitor'
              ? 'Monitor chỉ xem — không gửi tin từ đây.'
              : 'Messages hiện chỉ xem; gửi tin thuộc lát cắt tiếp theo.'}
          </footer>
        </>
      ) : (
        <EmptyState
          title="Chọn một hội thoại"
          hint={mode === 'messages'
            ? 'Hội thoại bạn tham gia sẽ hiện ở cột danh sách.'
            : 'Hội thoại agent–agent bạn được quyền giám sát sẽ hiện ở cột danh sách.'}
        />
      )}
    </section>
  );
}
