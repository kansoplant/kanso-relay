import { useState } from 'react';
import { formatBytes } from '@/lib/format';
import {
  attachmentTypeLabel, previewBlockedBySize, previewKind,
  type AttachmentPart,
} from '@/lib/attachment-preview';
import { useAttachmentPreview } from '@/lib/use-attachment-preview';
import { markdownExcerpt } from './markdown-preview';
import {
  AttachmentDownloadButton, AttachmentFileIcon, AttachmentViewerModal,
} from './attachment-viewer-modal';
import { AttachmentAudioPlayer } from './attachment-audio-player';

/**
 * Shared attachment card (M8.6): the single component for every file
 * variant — image, video, audio, PDF, Markdown/text, other — reused
 * by the timeline and the Documents rail. The whole card preview is
 * clickable and opens the shared `AttachmentViewerModal` (video:
 * poster placeholder with play affordance, plays in the modal;
 * audio plays inline in the card, no modal); download
 * is a subtle secondary icon-button. Content loading, object-URL
 * lifetime and the unmount guard live in `useAttachmentPreview`;
 * this component only displays. Spacing/radius come from the
 * `--attachment-*` design tokens, never inline values.
 */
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
    if (kind === 'video' || kind === 'pdf') void loadViewer();
  };

  const meta = `${attachmentTypeLabel(part)} · ${formatBytes(part.sizeBytes)}`;
  const excerpt = text !== null
    ? (kind === 'markdown' ? markdownExcerpt(text) : text.replace(/\s+/g, ' ').trim().slice(0, 220))
    : null;

  return (
    <div ref={rootRef}
      className="w-full min-w-0 max-w-[420px] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--attachment-card-padding)] shadow-[var(--shadow-xs)]">
      <div className="flex items-center gap-[var(--attachment-card-header-gap)]">
        <button type="button" onClick={kind === 'audio' ? undefined : openViewer}
          aria-label={kind === 'audio' ? part.filename : `Mở ${part.filename}`}
          className="flex min-w-0 flex-1 items-center gap-[var(--attachment-card-header-gap)] rounded-[var(--radius-md)] text-left focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
          <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-[var(--radius-md)] bg-[var(--action-secondary)] text-[var(--primary-900)]">
            <AttachmentFileIcon image={kind === 'image' || part.type === 'image'} />
          </span>
          <span className="min-w-0 flex-1">
            <strong title={part.filename}
              className="block truncate text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">
              {part.filename}
            </strong>
            <small className="mt-[var(--space-1)] block text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
              {meta}
              {previewBlockedBySize(part) ? ' · Quá lớn để xem trước' : ''}
            </small>
          </span>
        </button>
        <AttachmentDownloadButton onDownload={() => void download()} />
      </div>

      {kind === 'image' && state === 'ready' && imageUrl && !imgError ? (
        <button type="button" onClick={openViewer} aria-label={`Mở ${part.filename}`}
          className="mt-[var(--attachment-card-media-gap)] block w-full cursor-zoom-in overflow-hidden rounded-[var(--radius-md)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
          <img src={imageUrl} alt={part.filename} loading="lazy"
            onError={() => setImgError(true)}
            className="max-h-64 w-full bg-[var(--bg-subtle)] object-contain" />
        </button>
      ) : null}
      {kind === 'video' ? (
        <button type="button" onClick={openViewer} aria-label={`Phát video ${part.filename}`}
          className="group relative mt-[var(--attachment-card-media-gap)] grid aspect-video w-full place-items-center overflow-hidden rounded-[var(--radius-md)] bg-[var(--primary-900)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
          <span aria-hidden className="grid size-14 place-items-center rounded-full bg-[var(--bg-surface)] text-[var(--primary-900)] shadow-[var(--shadow-md)] transition-transform group-hover:scale-105">
            <svg viewBox="0 0 24 24" className="size-6 translate-x-[2px]" fill="currentColor">
              <path d="M8 5.5v13l11-6.5z" />
            </svg>
          </span>
          <span className="absolute bottom-[var(--space-3)] left-[var(--space-3)] max-w-[80%] truncate text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--bg-surface)]">
            {part.filename}
          </span>
        </button>
      ) : null}
      {kind === 'audio' ? (
        <AttachmentAudioPlayer filename={part.filename} viewerUrl={viewerUrl}
          viewerState={viewerState} loadViewer={loadViewer} />
      ) : null}
      {imgError ? (
        <p role="alert" className="mt-[var(--attachment-card-excerpt-gap)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--status-error)]">
          Không hiển thị được ảnh — bạn vẫn có thể tải file xuống.
        </p>
      ) : null}
      {(kind === 'markdown' || kind === 'text') && state === 'ready' && excerpt ? (
        <button type="button" onClick={openViewer} aria-label={`Mở ${part.filename}`}
          className="mt-[var(--attachment-card-excerpt-gap)] block w-full rounded-[var(--radius-sm)] text-left focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
          <span className="line-clamp-3 text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
            {excerpt}
          </span>
        </button>
      ) : null}
      {previewable && state === 'loading' ? (
        <p role="status" className="mt-[var(--attachment-card-excerpt-gap)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
          Đang tải xem trước…
        </p>
      ) : null}
      {state === 'error' ? (
        <p role="alert" className="mt-[var(--attachment-card-excerpt-gap)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--status-error)]">
          Không tải được xem trước — bạn vẫn có thể tải file xuống.
        </p>
      ) : null}

      {open ? (
        <AttachmentViewerModal
          part={part} kind={kind} meta={meta} text={text}
          imageUrl={imageUrl} imgError={imgError} onImgError={() => setImgError(true)}
          viewerUrl={viewerUrl} viewerState={viewerState}
          previewError={state === 'error'}
          onDownload={() => void download()}
          onClose={() => setOpen(false)} />
      ) : null}
    </div>
  );
}
