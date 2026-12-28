/**
 * Floating cards above the mobile composer pill (reply bar,
 * attachment chips, error/retry): each is its own translucent
 * card 8px above the pill on mobile, plain blocks in the
 * desktop footer. Split from message-composer.tsx for ES-21;
 * display only (ES-22) — state and handlers come from the
 * composer hook via props.
 */
import type { PointerEvent } from 'react';
import { cn } from '@/lib/utils';
import { formatBytes } from '@/lib/format';
import type { ComposerAttachment } from './use-message-composer';

export const FLOATING_CARD_CLASS = [
  'rounded-[var(--radius-2xl)] border border-[var(--border-default)]',
  'bg-[var(--bg-surface-translucent)] shadow-[var(--shadow-md)]',
  'backdrop-blur-[16px]',
  'md:rounded-[var(--radius-sm)] md:shadow-none md:backdrop-blur-none',
].join(' ');

export interface MessageComposerCardsProps {
  replyTo?: { id: string; label: string } | null;
  onCancelReply?: () => void;
  attachments: ComposerAttachment[];
  onRemoveAttachment: (id: string) => void;
  error: string | null;
  canSend: boolean;
  onRetry: () => void;
  onRetryPointerDown: (event: PointerEvent) => void;
  onRetryMouseDown: (event: { preventDefault: () => void }) => void;
}

export function MessageComposerCards(props: MessageComposerCardsProps) {
  return (
    <>
  {props.replyTo && (
    <div className={cn(FLOATING_CARD_CLASS,
      'flex min-h-11 items-center gap-2 px-3 py-1',
      'text-[length:var(--text-caption1)] leading-[var(--leading-caption1)]',
      'text-[var(--text-secondary)] md:mb-2 md:border-0',
      'md:bg-[var(--bg-subtle)]')}>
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
  {props.attachments.length > 0 && (
    <ul aria-label="Tệp đính kèm"
      className={cn(FLOATING_CARD_CLASS,
        'flex flex-wrap gap-2 p-2 md:mb-2 md:border-0',
        'md:bg-transparent md:p-0')}>
      {props.attachments.map((attachment) => (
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
            onClick={() => props.onRemoveAttachment(attachment.id)}
            aria-label={`Gỡ tệp ${attachment.name}`}
            className="coarse-touch-target grid min-h-11 min-w-11 shrink-0 place-items-center rounded-[var(--radius-sm)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]">
            ×
          </button>
        </li>
      ))}
    </ul>
  )}
  {props.error && (
    <div role="alert"
      className={cn(FLOATING_CARD_CLASS,
        'flex min-h-11 flex-wrap items-center gap-2 px-3 py-1',
        'border-[var(--status-error)]',
        'text-[length:var(--text-caption1)] leading-[var(--leading-caption1)]',
        'text-[var(--status-error)] md:mb-2 md:bg-transparent')}>
      <span className="min-w-0 flex-1">{props.error}</span>
      <button type="button" onClick={props.onRetry}
        onPointerDown={props.onRetryPointerDown}
            onMouseDown={props.onRetryMouseDown}
        disabled={!props.canSend}
        className="coarse-touch-target min-h-11 min-w-11 rounded-[var(--radius-sm)] px-3 font-medium underline underline-offset-2 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]">
        Thử lại
      </button>
    </div>
  )}
    </>
  );
}
