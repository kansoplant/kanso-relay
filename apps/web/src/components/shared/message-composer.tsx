/**
 * Messenger composer pill at every width (mobile plan
 * docs/plans/mobile-composer-pill-v0.1.md, chốt 28/12/2026;
 * desktop pill chốt 30/12/2026). Below `md`: floating pill
 * separate from the bottom menu. From `md`: in-flow footer
 * with no border/solid background, pill full width minus
 * 24px margins, light shadow. Attach is `+` on the left (no
 * paperclip, no mic — voice is a separate slice), send is a
 * round up-arrow with no text label, shown only when
 * sendVisible; text close to attach on one line, multiline
 * text full-width with buttons on their own row below (Muse
 * reference); reply/attachment/error cards float above.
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
import { layoutComposerTextarea } from './message-composer-view';
import { MessageComposerCards } from './message-composer-cards';

/**
 * Timeline end padding while composing: measured composer
 * height over its float stack (12px + safe-area + menu + 8px
 * gap, or keyboard inset + 8px, whichever taller) + 8px;
 * scroll-padding mirrors it. Desktop keeps pb-5 in flow.
 */
export const COMPOSER_TIMELINE_END_PADDING_CLASS = [
  'pb-[max(calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height,64px)+8px+var(--composer-height,52px)+8px),calc(var(--keyboard-inset,0px)+8px+var(--composer-height,52px)+8px))]',
  '[scroll-padding-bottom:max(calc(12px+env(safe-area-inset-bottom)+var(--mobile-menu-height,64px)+8px+var(--composer-height,52px)+8px),calc(var(--keyboard-inset,0px)+8px+var(--composer-height,52px)+8px))]',
  'md:pb-5 md:[scroll-padding-bottom:0px]',
].join(' ');

/**
 * Mobile position: fixed pill 12px from both edges, bottom
 * at the larger of the menu stack (PR #107 formula) and 8px
 * above the keyboard, so the menu stays keyboard-covered.
 * Desktop `md`: static in-flow footer.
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
  // Timeline padding follows real height from first frame.
  useMeasuredHeightVar(footerRef, '--composer-height');
  useKeyboardInsetVar();

  // Auto-grow + multiline boolean from the view helper.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const next = layoutComposerTextarea(el, {
      currentMultiline: multiline,
      sendVisible: composer.sendVisible,
    });
    setMultiline((prev) => (prev === next ? prev : next));
  }, [composer.draft, composer.sendVisible, multiline]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey) return;
    // IME composition (Vietnamese Telex etc.) must not send.
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    void composer.send();
  };

  // Send/retry tap must not blur a focused textarea (focus
  // falling to <body> closes the keyboard; preventing mouse
  // pointerdown can suppress click, so mouse uses mousedown).
  const keepInputFocus = (event: PointerEvent) => {
    if (event.pointerType === 'touch'
      && document.activeElement === inputRef.current) {
      event.preventDefault();
    }
  };
  const keepInputFocusMouse = (
    event: { preventDefault: () => void },
  ) => {
    if (document.activeElement === inputRef.current) {
      event.preventDefault();
    }
  };

  return (
    <footer ref={footerRef} data-message-composer
      className={cn(
        COMPOSER_MOBILE_POSITION_CLASS,
        'flex flex-col gap-2',
        'md:shrink-0 md:px-6 md:pb-5',
      )}>
      <MessageComposerCards
        replyTo={props.replyTo}
        onCancelReply={props.onCancelReply}
        attachments={composer.attachments}
        onRemoveAttachment={composer.removeAttachment}
        error={composer.error}
        canSend={composer.canSend}
        onRetry={() => void composer.send()}
        onRetryPointerDown={keepInputFocus}
        onRetryMouseDown={keepInputFocusMouse} />
      <form data-composer-pill
        className={cn(
          'flex flex-wrap items-end border border-[var(--border-default)]',
          'bg-[var(--bg-surface-translucent)] p-1',
          'shadow-[var(--shadow-md)] backdrop-blur-[16px]',
          'focus-within:border-[var(--border-focus)]',
          'focus-within:ring-2 focus-within:ring-[var(--primary-200)]',
          multiline
            ? 'rounded-[var(--radius-2xl)]'
            : 'rounded-[var(--radius-pill)]',
          'md:bg-[var(--bg-surface)] md:shadow-[var(--shadow-sm)]',
          'md:backdrop-blur-none',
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
          className={cn(multiline ? 'order-2' : 'order-1',
            'coarse-touch-target grid min-h-11 min-w-11 shrink-0',
            'place-items-center rounded-full text-[var(--text-secondary)]',
            '[transition:var(--transition-interactive)]',
            'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            'focus-visible:outline-none focus-visible:ring-2',
            'focus-visible:ring-[var(--border-focus)]')}>
          <svg aria-hidden viewBox="0 0 24 24"
            className="size-5"
            fill="none" stroke="currentColor" strokeWidth="1.75"
            strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
        <label className="sr-only" htmlFor="message-composer-input">
          Nhập tin nhắn
        </label>
        <textarea id="message-composer-input" ref={inputRef} rows={1}
          aria-describedby="message-composer-hint"
          value={composer.draft}
          onChange={(event) => composer.setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={`Nhắn tới ${props.threadTitle}…`}
          className={cn(
            multiline
              ? 'order-1 w-full shrink-0 basis-full px-3 pb-1 pt-3'
              : 'order-2 flex-1 px-1 py-2.5',
            'max-h-32 min-h-11 min-w-0 resize-none border-0',
            'bg-transparent text-[length:var(--text-body-md)]',
            'leading-[var(--leading-body-md)] text-[var(--text-primary)]',
            'placeholder:text-[var(--text-muted)] focus:outline-none',
          )} />
        <button type="submit" aria-label="Gửi tin nhắn"
          onPointerDown={keepInputFocus}
          onMouseDown={keepInputFocusMouse}
          disabled={!composer.canSend}
          className={cn(
            composer.sendVisible ? 'inline-flex' : 'hidden',
            multiline ? 'order-3 ml-auto' : 'order-3',
            'coarse-touch-target min-h-11 min-w-11 shrink-0',
            'items-center justify-center rounded-full',
            'bg-[var(--action-primary)] text-[var(--text-inverse)]',
            '[transition:var(--transition-interactive)]',
            'hover:bg-[var(--action-primary-hover)]',
            'disabled:cursor-not-allowed disabled:opacity-50',
            'focus-visible:outline-none focus-visible:ring-2',
            'focus-visible:ring-[var(--border-focus)]',
          )}>
          <svg aria-hidden viewBox="0 0 24 24"
            className="size-5"
            fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 19V5M5 12l7-7 7 7" />
          </svg>
        </button>
      </form>
      <p id="message-composer-hint" className="sr-only">
        Enter để gửi · Shift+Enter để xuống dòng
      </p>
      <span role="status" className="sr-only">
        {composer.sending ? 'Đang gửi tin nhắn…'
          : composer.uploading ? 'Đang tải tệp đính kèm…' : ''}
      </span>
    </footer>
  );
}
