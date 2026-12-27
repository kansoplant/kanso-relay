/**
 * Messenger composer (human-chat plan v0.1, slice 2): a separate
 * component so `conversation-workspace.tsx` stays at its ES-21
 * ceiling. Visual form follows the approved Messenger exports
 * (`docs/visual/screens/messenger/`): desktop footer bar with a
 * labelled Gửi button, mobile sticky bar with a round send
 * button and pill input, reserving bottom padding above the
 * floating mobile menu (COMPOSER_BOTTOM_PADDING_CLASS below).
 * Plan additions on top of the export:
 * multi-line input (Enter sends, Shift+Enter newline; mobile
 * keeps an explicit send button), attachment chips, and
 * sending/error/retry states that never lose the draft.
 * Rendered only when the server capability allows sending —
 * Monitor and viewer-token entries keep the read-only footer.
 */
import { useEffect, useRef, type KeyboardEvent } from 'react';
import { cn } from '@/lib/utils';
import { formatBytes } from '@/lib/format';
import type {
  AssetMessagePart, SendHumanMessageInput,
} from '@/lib/human-chat-api';
import { useMessageComposer } from './use-message-composer';

/**
 * Timeline end padding while the composer is in flow (it is not
 * fixed like the mobile read-only pill, so no measured-height
 * formula is needed here; the menu clearance below lives on the
 * composer itself, so the timeline simply shrinks above it).
 */
export const COMPOSER_TIMELINE_END_PADDING_CLASS = 'pb-4 md:pb-5';

/**
 * Composer bottom padding. On mobile the composer stays in flow
 * at the bottom of the h-dvh frame, so it reserves the same
 * stack the read-only footer floats over (read-only-chat-footer
 * `bottom-[...]` formula): 12px bottom inset + safe-area +
 * measured menu height (--mobile-menu-height) + 8px gap. That
 * puts the input/attach/send row wholly above the floating
 * MobileBottomNav pill at any measured menu height (e.g. 200%
 * text zoom), with no z-index change and the menu left visible.
 * The 64px fallback in var(--mobile-menu-height, 64px) is only
 * a safety net for an unset/unmeasured variable (matching the
 * tokens.css default and the pill's minimum height); the real
 * height is measured before first paint, so the fallback is not
 * the mechanism that prevents first-frame overlap. Desktop from
 * md keeps the previous pb-3 (no mobile menu to clear).
 */
export const COMPOSER_BOTTOM_PADDING_CLASS =
  'pb-[calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height,64px)+8px)] md:pb-3';

export interface MessageComposerProps {
  threadId: string;
  /** Identity + access + mode fingerprint; change clears draft. */
  contextKey: string;
  threadTitle: string;
  replyTo?: { id: string; label: string } | null;
  onCancelReply?: () => void;
  send: (input: SendHumanMessageInput) => Promise<unknown>;
  upload: (file: File) => Promise<AssetMessagePart>;
  onSent?: () => void;
  onAccessLost?: (err: unknown) => void;
}

export function MessageComposer(props: MessageComposerProps) {
  const composer = useMessageComposer({
    threadId: props.threadId, contextKey: props.contextKey,
    replyToMessageId: props.replyTo?.id,
    send: props.send, upload: props.upload,
    onSent: props.onSent, onAccessLost: props.onAccessLost,
  });
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Auto-grow up to the max height, then scroll inside.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }, [composer.draft]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    // IME composition (Vietnamese Telex etc.) must not send.
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    void composer.send();
  };

  return (
    <footer data-message-composer
      className={cn(
        'shrink-0 border-t border-[var(--border-default)]',
        'bg-[var(--bg-surface)] px-3 pt-2 md:px-5 md:py-3',
        COMPOSER_BOTTOM_PADDING_CLASS,
      )}>
      {props.replyTo && (
        <div className="mb-2 flex min-h-11 items-center gap-2 rounded-[var(--radius-sm)] bg-[var(--bg-subtle)] px-3 py-1 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">
          <span className="min-w-0 flex-1 truncate">
            Trả lời: {props.replyTo.label}
          </span>
          <button type="button" onClick={props.onCancelReply}
            aria-label="Huỷ trả lời"
            className="coarse-touch-target grid min-h-11 min-w-11 place-items-center rounded-[var(--radius-sm)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]">
            ×
          </button>
        </div>
      )}
      {composer.attachments.length > 0 && (
        <ul aria-label="Tệp đính kèm" className="mb-2 flex flex-wrap gap-2">
          {composer.attachments.map((attachment) => (
            <li key={attachment.id}
              className="flex min-h-11 max-w-full items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-canvas)] py-1 pr-1 pl-3 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)]">
              <span className="min-w-0">
                <span className="block max-w-48 truncate font-medium text-[var(--text-primary)]">
                  {attachment.name}
                </span>
                <span className={attachment.status === 'error'
                  ? 'block text-[var(--status-error)]'
                  : 'block text-[var(--text-muted)]'}>
                  {attachment.status === 'uploading'
                    ? 'Đang tải lên…'
                    : attachment.status === 'error'
                      ? attachment.error ?? 'Không tải được tệp này.'
                      : formatBytes(attachment.sizeBytes)}
                </span>
              </span>
              <button type="button"
                onClick={() => composer.removeAttachment(attachment.id)}
                aria-label={`Gỡ tệp ${attachment.name}`}
                className="coarse-touch-target grid min-h-11 min-w-11 shrink-0 place-items-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]">
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {composer.error && (
        <div role="alert"
          className="mb-2 flex min-h-11 flex-wrap items-center gap-2 rounded-[var(--radius-sm)] border border-[var(--status-error)] px-3 py-1 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--status-error)]">
          <span className="min-w-0 flex-1">{composer.error}</span>
          <button type="button" onClick={() => void composer.send()}
            disabled={!composer.canSend}
            className="coarse-touch-target min-h-11 min-w-11 rounded-[var(--radius-sm)] px-3 font-medium underline underline-offset-2 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]">
            Thử lại
          </button>
        </div>
      )}
      <form className="flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void composer.send();
        }}>
        <input ref={fileRef} type="file" multiple hidden
          aria-hidden tabIndex={-1}
          onChange={(event) => {
            if (event.target.files) composer.addFiles(event.target.files);
            event.target.value = '';
          }} />
        <button type="button" aria-label="Đính kèm tệp"
          onClick={() => fileRef.current?.click()}
          className="coarse-touch-target grid min-h-11 min-w-11 shrink-0 place-items-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] md:min-h-10 md:min-w-10">
          <svg aria-hidden viewBox="0 0 24 24" className="size-5"
            fill="none" stroke="currentColor" strokeWidth="1.75"
            strokeLinecap="round" strokeLinejoin="round">
            <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
          </svg>
        </button>
        <label className="sr-only" htmlFor="message-composer-input">
          Nhập tin nhắn
        </label>
        <textarea id="message-composer-input" ref={inputRef} rows={1}
          value={composer.draft}
          onChange={(event) => composer.setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={`Nhắn tới ${props.threadTitle}…`}
          className="max-h-32 min-h-11 min-w-0 flex-1 resize-none rounded-[22px] border border-[var(--border-default)] bg-[var(--bg-subtle)] px-4 py-2.5 text-[length:var(--text-body-md)] leading-[var(--leading-body-md)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-focus)] focus:bg-[var(--bg-surface)] focus:outline-none focus:ring-2 focus:ring-[var(--primary-200)] md:min-h-10 md:rounded-[var(--radius-sm)] md:px-3 md:py-2" />
        <button type="submit" aria-label="Gửi tin nhắn"
          disabled={!composer.canSend}
          className="coarse-touch-target inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-2 rounded-full bg-[var(--action-primary)] px-3 text-[var(--text-inverse)] [transition:var(--transition-interactive)] hover:bg-[var(--action-primary-hover)] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] md:min-h-10 md:rounded-[var(--radius-sm)] md:px-4">
          <span className="hidden font-medium md:inline">
            {composer.sending ? 'Đang gửi…' : 'Gửi'}
          </span>
          <svg aria-hidden viewBox="0 0 24 24" className="size-4"
            fill="none" stroke="currentColor" strokeWidth="1.75"
            strokeLinecap="round" strokeLinejoin="round">
            <line x1="22" y1="2" x2="11" y2="13" />
            <polygon points="22 2 15 22 11 13 2 9 22 2" />
          </svg>
        </button>
      </form>
      <p className="mt-1 hidden text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] text-[var(--text-muted)] md:block">
        Enter để gửi · Shift+Enter để xuống dòng
      </p>
      <span role="status" className="sr-only">
        {composer.sending ? 'Đang gửi tin nhắn…'
          : composer.uploading ? 'Đang tải tệp đính kèm…' : ''}
      </span>
    </footer>
  );
}
