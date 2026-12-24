import { useEffect, useState } from 'react';
import type { AttachmentPart, PreviewKind } from '@/lib/attachment-preview';
import { MarkdownPreview } from './markdown-preview';
import { cn } from '@/lib/utils';

/**
 * Shared attachment viewer (M8.6): one modal for every attachment
 * variant — image, video, audio, PDF, Markdown/text, other — used by
 * the timeline and the Documents rail through `AttachmentCard`.
 * Display only; content loading and object-URL lifetime stay in
 * `useAttachmentPreview`. All sizing/spacing comes from design
 * tokens (`--attachment-*` in styles/tokens.css), never inline values.
 */
export function AttachmentFileIcon({ image }: { image: boolean }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none"
      stroke="currentColor" strokeWidth="1.75">
      {image
        ? <><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="9" cy="10" r="1.6" /><path d="m5 17 4.5-4.5 3 3L16 12l3 3" /></>
        : <><path d="M7 3h7l4 4v14H7z" /><path d="M14 3v4h4" /></>}
    </svg>
  );
}

/**
 * Subtle secondary download affordance: icon button on the card,
 * icon + small label in the modal footer. Never an underlined link.
 */
export function AttachmentDownloadButton({ onDownload, labelled = false }: {
  onDownload: () => void;
  labelled?: boolean;
}) {
  return (
    <button type="button" onClick={onDownload} aria-label="Tải xuống" title="Tải xuống"
      className={cn(
        'grid min-h-11 shrink-0 place-items-center rounded-full text-[var(--text-muted)]',
        'transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--primary-900)]',
        'focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
        labelled
          ? 'flex items-center gap-[var(--space-2)] px-[var(--space-4)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium'
          : 'min-w-11',
      )}>
      <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-sm)]" fill="none"
        stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 4v11m0 0 4-4m-4 4-4-4" /><path d="M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2" />
      </svg>
      {labelled ? 'Tải xuống' : null}
    </button>
  );
}

interface AttachmentViewerModalProps {
  part: AttachmentPart;
  kind: PreviewKind;
  meta: string;
  text: string | null;
  imageUrl: string | null;
  imgError: boolean;
  onImgError: () => void;
  viewerUrl: string | null;
  viewerState: 'idle' | 'loading' | 'ready' | 'error';
  previewError: boolean;
  onDownload: () => void;
  onClose: () => void;
}

export function AttachmentViewerModal(props: AttachmentViewerModalProps) {
  const { part, kind, meta, text, imageUrl, imgError, viewerUrl, viewerState } = props;
  const [tab, setTab] = useState<'preview' | 'source'>('preview');

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      // Topmost layer: consume Escape so an underlying slide-over
      // or dialog does not also close.
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div role="dialog" aria-modal="true" aria-label={part.filename}
      className="fixed inset-0 z-[var(--z-dialog)] grid place-items-center bg-[var(--overlay-backdrop)] p-[var(--space-4)]"
      onClick={props.onClose}>
      <div className="flex max-h-[85dvh] w-full max-w-3xl flex-col rounded-[var(--radius-xl)] bg-[var(--bg-surface)] shadow-[var(--shadow-lg)]"
        onClick={(event) => event.stopPropagation()}>
        <header className="flex flex-wrap items-center gap-[var(--space-3)] border-b border-[var(--border-default)] px-[var(--attachment-modal-padding-x)] py-[var(--attachment-modal-header-padding-y)]">
          <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-[var(--radius-md)] bg-[var(--action-secondary)] text-[var(--primary-900)]">
            <AttachmentFileIcon image={kind === 'image' || part.type === 'image'} />
          </span>
          <span className="min-w-0 flex-1">
            <strong title={part.filename}
              className="block truncate text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] text-[var(--text-primary)]">
              {part.filename}
            </strong>
            <small className="mt-[var(--space-1)] block text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
              {meta}
            </small>
          </span>
          {(kind === 'markdown' || kind === 'text') ? (
            <span role="tablist" aria-label="Chế độ xem" className="order-4 flex w-full shrink-0 justify-center rounded-full bg-[var(--bg-subtle)] p-1 sm:order-none sm:w-auto">
              {(['preview', 'source'] as const).map((value) => (
                <button key={value} type="button" role="tab" aria-selected={tab === value}
                  onClick={() => setTab(value)}
                  className={cn('min-h-11 rounded-full px-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]',
                    tab === value && 'bg-[var(--bg-surface)] font-semibold text-[var(--primary-900)] shadow-[var(--shadow-xs)]')}>
                  {value === 'preview' ? 'Xem trước' : 'Mã nguồn'}
                </button>
              ))}
            </span>
          ) : null}
          <button type="button" aria-label="Đóng" onClick={props.onClose}
            className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
            <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.75">
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-[var(--attachment-modal-padding-x)] py-[var(--attachment-modal-content-padding-y)]">
          {kind === 'image' && imageUrl && !imgError ? (
            <img src={imageUrl} alt={part.filename} onError={props.onImgError}
              className="mx-auto max-h-[70dvh] w-auto max-w-full rounded-[var(--radius-md)] object-contain" />
          ) : (kind === 'video' || kind === 'audio' || kind === 'pdf') && viewerState === 'loading' ? (
            <p role="status" className="text-[var(--text-muted)]">Đang tải…</p>
          ) : kind === 'video' && viewerUrl ? (
            <video src={viewerUrl} controls autoPlay playsInline
              className="mx-auto max-h-[70dvh] w-full rounded-[var(--radius-md)] bg-black" />
          ) : kind === 'audio' && viewerUrl ? (
            <audio src={viewerUrl} controls autoPlay className="w-full" />
          ) : kind === 'pdf' && viewerUrl ? (
            <iframe src={viewerUrl} title={part.filename}
              className="h-[70dvh] w-full rounded-[var(--radius-md)] border border-[var(--border-default)]" />
          ) : text !== null && tab === 'preview' && kind === 'markdown' ? (
            <MarkdownPreview source={text} />
          ) : text !== null ? (
            <pre className="whitespace-pre-wrap break-words font-[family-name:var(--font-mono)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">
              {text}
            </pre>
          ) : (
            <div className="grid place-items-center gap-[var(--space-3)] py-[var(--space-8)] text-center text-[var(--text-muted)]">
              <AttachmentFileIcon image={part.type === 'image'} />
              <p className="text-[var(--text-secondary)]">
                {viewerState === 'error' || props.previewError || imgError
                  ? 'Không xem trực tiếp được file này.'
                  : 'File này không xem trực tiếp được trong Relay.'}
              </p>
              <p className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)]">{meta}</p>
            </div>
          )}
        </div>
        <footer className="flex justify-end border-t border-[var(--border-default)] px-[var(--attachment-modal-padding-x)] py-[var(--space-3)]">
          <AttachmentDownloadButton labelled onDownload={props.onDownload} />
        </footer>
      </div>
    </div>
  );
}
