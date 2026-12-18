import { useEffect, useState } from 'react';
import { formatBytes } from '@/lib/format';
import {
  attachmentTypeLabel, previewBlockedBySize, previewKind,
  type AttachmentPart,
} from '@/lib/attachment-preview';
import { useAttachmentPreview } from '@/lib/use-attachment-preview';
import { MarkdownPreview, markdownExcerpt } from './markdown-preview';
import { cn } from '@/lib/utils';

/**
 * Compact attachment card with bounded preview (M8.6 PR2). Content
 * loading, object-URL lifetime and the unmount guard live in
 * `useAttachmentPreview`; this component only displays. Types/sizes
 * outside the preview policy render download-only.
 */
function FileIcon({ image }: { image: boolean }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none"
      stroke="currentColor" strokeWidth="1.75">
      {image
        ? <><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="9" cy="10" r="1.6" /><path d="m5 17 4.5-4.5 3 3L16 12l3 3" /></>
        : <><path d="M7 3h7l4 4v14H7z" /><path d="M14 3v4h4" /></>}
    </svg>
  );
}

interface AttachmentCardProps {
  part: AttachmentPart;
  onDownload: (id: string) => Promise<Blob>;
}

export function AttachmentCard(props: AttachmentCardProps) {
  // Keyed by asset: reusing this position for another asset (thread
  // switch, list reorder) unmounts the old card, revoking its object
  // URL and invalidating any fetch still in flight for it.
  return <AttachmentCardInner key={props.part.assetId} {...props} />;
}

function AttachmentCardInner({ part, onDownload }: AttachmentCardProps) {
  const kind = previewKind(part);
  const previewable = kind !== 'download';
  const { state, text, imageUrl, viewerUrl, viewerState, loadViewer, rootRef, download } =
    useAttachmentPreview(part, kind, onDownload);
  const [open, setOpen] = useState(false);
  const [imgError, setImgError] = useState(false);
  const openViewer = () => {
    setOpen(true);
    if (kind === 'video' || kind === 'audio' || kind === 'pdf') void loadViewer();
  };
  const [tab, setTab] = useState<'preview' | 'source'>('preview');

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const meta = `${attachmentTypeLabel(part)} · ${formatBytes(part.sizeBytes)}`;
  const excerpt = text !== null
    ? (kind === 'markdown' ? markdownExcerpt(text) : text.replace(/\s+/g, ' ').trim().slice(0, 220))
    : null;

  return (
    <div ref={rootRef}
      className="w-full min-w-0 max-w-[420px] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-3)] shadow-[var(--shadow-xs)]">
      <button type="button" onClick={openViewer} aria-label={`Mở ${part.filename}`}
        className="flex w-full items-center gap-[var(--space-3)] text-left">
        <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-[var(--radius-md)] bg-[var(--action-secondary)] text-[var(--primary-900)]">
          <FileIcon image={kind === 'image' || part.type === 'image'} />
        </span>
        <span className="min-w-0 flex-1">
          <strong title={part.filename}
            className="block truncate text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">
            {part.filename}
          </strong>
          <small className="block text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
            {meta}
            {previewBlockedBySize(part) ? ' · Quá lớn để xem trước' : ''}
          </small>
        </span>
      </button>

      {kind === 'image' && state === 'ready' && imageUrl && !imgError ? (
        <button type="button" onClick={openViewer} aria-label={`Mở ${part.filename}`}
          className="mt-[var(--space-3)] block w-full cursor-zoom-in overflow-hidden rounded-[var(--radius-md)]">
          <img src={imageUrl} alt={part.filename} loading="lazy"
            onError={() => setImgError(true)}
            className="max-h-64 w-full object-contain bg-[var(--bg-subtle)]" />
        </button>
      ) : null}
      {imgError ? (
        <p role="alert" className="mt-[var(--space-2)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--status-error)]">
          Không hiển thị được ảnh — bạn vẫn có thể tải file xuống.
        </p>
      ) : null}
      {(kind === 'markdown' || kind === 'text') && state === 'ready' && excerpt ? (
        <button type="button" onClick={openViewer} aria-label={`Mở ${part.filename}`}
          className="mt-[var(--space-2)] block w-full text-left">
          <span className="line-clamp-3 text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
            {excerpt}
          </span>
        </button>
      ) : null}
      {previewable && state === 'loading' ? (
        <p role="status" className="mt-[var(--space-2)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
          Đang tải xem trước…
        </p>
      ) : null}
      {state === 'error' ? (
        <p role="alert" className="mt-[var(--space-2)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--status-error)]">
          Không tải được xem trước — bạn vẫn có thể tải file xuống.
        </p>
      ) : null}

      <div className="mt-[var(--space-1)] flex justify-end">
        <button type="button" onClick={() => void download()}
          className="min-h-11 rounded-[var(--radius-md)] px-[var(--space-2)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-semibold text-[var(--text-muted)] underline hover:bg-[var(--bg-hover)]">
          Tải xuống
        </button>
      </div>

      {open ? (
        <div role="dialog" aria-modal="true" aria-label={part.filename}
          className="fixed inset-0 z-50 grid place-items-center bg-[var(--overlay-backdrop)] p-[var(--space-4)]"
          onClick={() => setOpen(false)}>
          <div className="flex max-h-[85dvh] w-full max-w-3xl flex-col rounded-[var(--radius-xl)] bg-[var(--bg-surface)] shadow-[var(--shadow-lg)]"
            onClick={(event) => event.stopPropagation()}>
            <header className="flex items-center gap-[var(--space-3)] border-b border-[var(--border-default)] px-[var(--space-4)] py-[var(--space-3)]">
              <span className="min-w-0 flex-1">
                <strong title={part.filename} className="block truncate">{part.filename}</strong>
                <small className="text-[var(--text-muted)]">{meta}</small>
              </span>
              {(kind === 'markdown' || kind === 'text') ? (
                <span role="tablist" aria-label="Chế độ xem" className="flex rounded-full bg-[var(--bg-subtle)] p-1">
                  {(['preview', 'source'] as const).map((value) => (
                    <button key={value} type="button" role="tab" aria-selected={tab === value}
                      onClick={() => setTab(value)}
                      className={cn('min-h-11 rounded-full px-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)]',
                        tab === value && 'bg-[var(--bg-surface)] font-semibold text-[var(--primary-900)] shadow-[var(--shadow-xs)]')}>
                      {value === 'preview' ? 'Xem trước' : 'Mã nguồn'}
                    </button>
                  ))}
                </span>
              ) : null}
              <button type="button" aria-label="Đóng" onClick={() => setOpen(false)}
                className="grid min-h-11 min-w-11 place-items-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]">
                <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.75">
                  <path d="m6 6 12 12M18 6 6 18" />
                </svg>
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto px-[var(--space-4)] py-[var(--space-3)]">
              {kind === 'image' && imageUrl && !imgError ? (
                <img src={imageUrl} alt={part.filename} onError={() => setImgError(true)}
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
                <div className="grid place-items-center gap-[var(--space-2)] py-[var(--space-6)] text-center">
                  <FileIcon image={part.type === 'image'} />
                  <p className="text-[var(--text-secondary)]">
                    {viewerState === 'error' || state === 'error' || imgError
                      ? 'Không xem trực tiếp được file này.'
                      : 'File này không xem trực tiếp được trong Relay.'}
                  </p>
                  <p className="text-[length:var(--text-caption1)] text-[var(--text-muted)]">{meta}</p>
                </div>
              )}
            </div>
            <footer className="border-t border-[var(--border-default)] px-[var(--space-4)] py-[var(--space-3)] text-right">
              <button type="button" onClick={() => void download()}
                className="min-h-11 rounded-[var(--radius-md)] bg-[var(--action-primary)] px-[var(--space-4)] font-semibold text-[var(--text-inverse)] hover:bg-[var(--action-primary-hover)]">
                Tải xuống
              </button>
            </footer>
          </div>
        </div>
      ) : null}
    </div>
  );
}
