/**
 * Messenger composer (human-chat plan v0.1; mobile pill plan
 * docs/plans/mobile-composer-pill-v0.1.md, Owner chốt
 * 28/12/2026 from Muse reference screenshots). Desktop from
 * `md` keeps the in-flow footer bar with a labelled Gửi
 * button. Below `md` the composer is its own floating pill,
 * separate from the floating MobileBottomNav pill (8px gap of
 * chat showing between them, no shared background): attach
 * (plus) and send (round arrow-up) sit inside the pill, send
 * appears only when the hook's mobileSendVisible boolean says
 * there is something sendable, and the pill grows with
 * multiline text. Reply / attachment / error blocks are
 * floating cards stacked 8px above the pill. Rendered only
 * when the server capability allows sending — Monitor and
 * viewer-token entries keep the read-only footer.
 */
import {
  useLayoutEffect, useRef, useState,
  type KeyboardEvent, type PointerEvent,
} from 'react';
import { cn } from '@/lib/utils';
import type {
  AssetMessagePart, SendHumanMessageInput,
} from '@/lib/human-chat-api';
import {
  useMeasuredHeightVar,
} from '@/components/layout/use-measured-height-var';
import {
  useKeyboardInsetVar,
} from '@/components/layout/use-keyboard-inset-var';
import { useMessageComposer } from './use-message-composer';
import { isMultilineMeasure } from './message-composer-view';
import { MessageComposerCards } from './message-composer-cards';

/**
 * Timeline end padding while composing. Mobile: the composer
 * floats over the timeline, so the end padding follows its
 * measured height (--composer-height, published before paint
 * like the read-only footer) over the same stack it floats on
 * — 12px inset + safe-area + measured menu height + 8px gap +
 * composer height + 8px breathing room — or, with the
 * keyboard open, keyboard inset + 8px + composer + 8px,
 * whichever is taller; scroll-padding mirrors it so keyboard
 * focus is never covered. Desktop keeps pb-5 in flow.
 */
export const COMPOSER_TIMELINE_END_PADDING_CLASS = [
  'pb-[max(calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height,64px)+8px+var(--composer-height,52px)+8px),calc(var(--keyboard-inset,0px)+8px+var(--composer-height,52px)+8px))]',
  '[scroll-padding-bottom:max(calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height,64px)+8px+var(--composer-height,52px)+8px),calc(var(--keyboard-inset,0px)+8px+var(--composer-height,52px)+8px))]',
  'md:pb-5 md:[scroll-padding-bottom:0px]',
].join(' ');

/**
 * Mobile composer position: fixed pill 12px from both edges,
 * bottom at the larger of (a) the stack above the floating
 * menu — 12px + safe-area + measured menu height + 8px gap,
 * the PR #107 formula with the 64px var fallback only as a
 * safety net — and (b) 8px above the on-screen keyboard
 * (--keyboard-inset), so with the keyboard open the pill sits
 * on the keyboard and the menu stays covered by it. Layer is
 * the read-only footer's z, under the menu. Desktop from `md`
 * returns to the static in-flow footer.
 */
export const COMPOSER_MOBILE_POSITION_CLASS =
  'fixed inset-x-3 z-[var(--z-readonly-footer)] '
  + 'bottom-[max(calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height,64px)+8px),calc(var(--keyboard-inset,0px)+8px))] '
  + 'md:static md:z-auto';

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
  const footerRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [multiline, setMultiline] = useState(false);
  // Timeline padding follows the real composer height (cards
  // included) from the first painted frame.
  useMeasuredHeightVar(footerRef, '--composer-height');
  useKeyboardInsetVar();

  // Auto-grow up to 128px, then scroll inside; measure the
  // displayed line count from the same layout pass (wrap
  // without newline counts; threshold from computed metrics).
  // Re-measure when the send button appears/disappears: the
  // textarea narrows and may wrap an extra line.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const scrollHeight = el.scrollHeight;
    el.style.height = `${Math.min(scrollHeight, 128)}px`;
    const style = window.getComputedStyle(el);
    const px = (value: string) => Number.parseFloat(value) || 0;
    const next = isMultilineMeasure({
      scrollHeight,
      lineHeight: px(style.lineHeight),
      paddingTop: px(style.paddingTop),
      paddingBottom: px(style.paddingBottom),
      borderTop: px(style.borderTopWidth),
      borderBottom: px(style.borderBottomWidth),
    });
    setMultiline((prev) => (prev === next ? prev : next));
  }, [composer.draft, composer.mobileSendVisible]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    // IME composition (Vietnamese Telex etc.) must not send.
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    void composer.send();
  };

  // Tapping send/retry while the textarea holds focus must not
  // blur it: the send button leaves the DOM after a successful
  // send, and focus falling to <body> would close the mobile
  // keyboard. Preventing the pointerdown default keeps focus
  // (and the keyboard) in the textarea; the click still fires.
  // When the textarea is not focused this does nothing, so
  // focus is never stolen.
  const keepInputFocus = (event: PointerEvent) => {
    if (document.activeElement === inputRef.current) {
      event.preventDefault();
    }
  };

  return (
    <footer ref={footerRef} data-message-composer
      className={cn(
        COMPOSER_MOBILE_POSITION_CLASS,
        'flex flex-col gap-2 md:shrink-0 md:gap-0',
        'md:border-t md:border-[var(--border-default)]',
        'md:bg-[var(--bg-surface)] md:px-5 md:py-3',
      )}>
      <MessageComposerCards
        replyTo={props.replyTo}
        onCancelReply={props.onCancelReply}
        attachments={composer.attachments}
        onRemoveAttachment={composer.removeAttachment}
        error={composer.error}
        canSend={composer.canSend}
        onRetry={() => void composer.send()}
        onRetryPointerDown={keepInputFocus} />
      <form data-composer-pill
        className={cn(
          'flex items-end gap-1 border border-[var(--border-default)]',
          'bg-[var(--bg-surface-translucent)] p-1',
          'shadow-[var(--shadow-md)] backdrop-blur-[16px]',
          multiline
            ? 'rounded-[var(--radius-2xl)]'
            : 'rounded-[var(--radius-pill)]',
          'md:gap-2 md:rounded-none md:border-0 md:bg-transparent',
          'md:p-0 md:shadow-none md:backdrop-blur-none',
        )}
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
          className="coarse-touch-target grid min-h-11 min-w-11 shrink-0 place-items-center rounded-full text-[var(--text-secondary)] [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] md:min-h-10 md:min-w-10 md:rounded-[var(--radius-sm)]">
          <svg aria-hidden viewBox="0 0 24 24"
            className="size-5 md:hidden"
            fill="none" stroke="currentColor" strokeWidth="1.75"
            strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
          <svg aria-hidden viewBox="0 0 24 24"
            className="hidden size-5 md:block"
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
          className="max-h-32 min-h-11 min-w-0 flex-1 resize-none border-0 bg-transparent px-2 py-2.5 text-[length:var(--text-body-md)] leading-[var(--leading-body-md)] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none md:min-h-10 md:rounded-[var(--radius-sm)] md:border md:border-[var(--border-default)] md:bg-[var(--bg-subtle)] md:px-3 md:py-2 md:focus:border-[var(--border-focus)] md:focus:bg-[var(--bg-surface)] md:focus:ring-2 md:focus:ring-[var(--primary-200)]" />
        <button type="submit" aria-label="Gửi tin nhắn"
          onPointerDown={keepInputFocus}
          disabled={!composer.canSend}
          className={cn(
            composer.mobileSendVisible ? 'inline-flex' : 'hidden',
            'coarse-touch-target min-h-11 min-w-11 shrink-0',
            'items-center justify-center gap-2 rounded-full',
            'bg-[var(--action-primary)] px-3 text-[var(--text-inverse)]',
            '[transition:var(--transition-interactive)]',
            'hover:bg-[var(--action-primary-hover)]',
            'disabled:cursor-not-allowed disabled:opacity-50',
            'focus-visible:outline-none focus-visible:ring-2',
            'focus-visible:ring-[var(--border-focus)]',
            'md:inline-flex md:min-h-10 md:rounded-[var(--radius-sm)] md:px-4',
          )}>
          <span className="hidden font-medium md:inline">
            {composer.sending ? 'Đang gửi…' : 'Gửi'}
          </span>
          <svg aria-hidden viewBox="0 0 24 24"
            className="size-5 md:hidden"
            fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 19V5M5 12l7-7 7 7" />
          </svg>
          <svg aria-hidden viewBox="0 0 24 24"
            className="hidden size-4 md:block"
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
