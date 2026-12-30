import { useState, type ReactNode } from 'react';
import { formatBytes } from '@/lib/format';
import {
  attachmentTypeLabel, previewKind, type AttachmentPart,
} from '@/lib/attachment-preview';
import { useAttachmentPreview } from '@/lib/use-attachment-preview';
import {
  AttachmentFileIcon, AttachmentViewerModal,
} from './attachment-viewer-modal';

/**
 * Shared file-rail row frame: 36px icon box, one-line name and
 * one small metadata line. RailFileRow (button, opens the
 * viewer) and RailLinkRow (one external link) render through
 * this frame so file and link rows never drift apart.
 */
export function RailRowContent({ icon, title, titleAttr, meta, trailing }: {
  icon: ReactNode;
  title: string;
  /** Full text for the native tooltip when the name truncates. */
  titleAttr?: string;
  meta: string;
  trailing?: ReactNode;
}) {
  return (
    <>
      <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-[var(--radius-md)] bg-[var(--action-secondary)] text-[var(--primary-900)]">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <strong title={titleAttr ?? title}
          className="block truncate text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--text-primary)]">
          {title}
        </strong>
        <small className="block truncate text-[length:var(--text-caption2)] leading-[var(--leading-caption2)] font-medium tabular-nums text-[var(--text-secondary)]">
          {meta}
        </small>
      </span>
      {trailing}
    </>
  );
}

/**
 * File-rail row (V0 contract): type icon + name + size + sender +
 * time only — never an inline preview, and no content fetch until
 * the row is clicked and the shared viewer modal opens.
 */
export function RailFileRow({ part, sender, time, onDownload }: {
  part: AttachmentPart;
  sender: string;
  time: string;
  onDownload: (assetId: string) => Promise<Blob>;
}) {
  const kind = previewKind(part);
  const preview = useAttachmentPreview(
    part, kind, onDownload, { lazyInline: false });
  const [open, setOpen] = useState(false);
  const [imgError, setImgError] = useState(false);
  const meta = `${attachmentTypeLabel(part)} · ${formatBytes(part.sizeBytes)}`;
  const openViewer = () => {
    setOpen(true);
    if (kind === 'video' || kind === 'audio' || kind === 'pdf') {
      void preview.loadViewer();
    } else if (kind !== 'download') {
      void preview.load();
    }
  };
  return (
    <>
      <button type="button" onClick={openViewer}
        aria-label={`Mở ${part.filename}`}
        className="flex min-h-11 w-full min-w-0 items-center gap-[var(--space-3)] rounded-[var(--radius-md)] text-left transition-[transform,opacity] active:scale-[0.99] active:opacity-80 focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
        <RailRowContent title={part.filename}
          meta={`${meta} · ${sender} · ${time}`}
          icon={(
            <AttachmentFileIcon
              image={kind === 'image' || part.type === 'image'} />
          )} />
      </button>
      {open ? (
        <AttachmentViewerModal
          part={part} kind={kind} meta={meta} text={preview.text}
          imageUrl={preview.imageUrl} imgError={imgError}
          onImgError={() => setImgError(true)}
          viewerUrl={preview.viewerUrl} viewerState={preview.viewerState}
          previewError={preview.state === 'error'}
          onDownload={() => void preview.download()}
          onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}
