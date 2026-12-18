import type { MessagePart } from '@kanso-relay/shared';

/**
 * Bounded attachment preview policy (M8.6 PR2, plan §8 item 2).
 *
 * Only safe types preview in the browser, fetched through the
 * existing authorised download endpoint (auth header, grant-checked):
 * Markdown/text up to 1 MiB and raster images up to 10 MiB render
 * inline in the card; video/audio/PDF up to 50 MiB load only when
 * the card is clicked and play/render in the modal viewer. SVG
 * (script-injection risk), HTML, Office/ZIP and oversize files open
 * a metadata modal with download. No public or signed URLs, no
 * server thumbnails in this slice.
 */
export const TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;
export const IMAGE_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;
export const MEDIA_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;

export type AttachmentPart = Extract<MessagePart, { type: 'file' | 'image' }>;
export type PreviewKind = 'markdown' | 'text' | 'image' | 'video' | 'audio' | 'pdf' | 'download';

const TEXT_EXTENSIONS = new Set(['md', 'markdown', 'txt', 'log', 'json', 'csv']);
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'mov', 'm4v']);
const AUDIO_EXTENSIONS = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac']);

function extension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

export function previewKind(part: AttachmentPart): PreviewKind {
  const mime = part.mimeType.toLowerCase().split(';')[0].trim();
  const ext = extension(part.filename);
  if (mime === 'image/svg+xml' || ext === 'svg') return 'download';
  if (mime === 'text/markdown' || ext === 'md' || ext === 'markdown') {
    return part.sizeBytes <= TEXT_PREVIEW_MAX_BYTES ? 'markdown' : 'download';
  }
  if (mime === 'text/plain' || mime === 'application/json' || mime === 'text/csv'
    || TEXT_EXTENSIONS.has(ext)) {
    return part.sizeBytes <= TEXT_PREVIEW_MAX_BYTES ? 'text' : 'download';
  }
  if (part.type === 'image' || mime.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) {
    return part.sizeBytes <= IMAGE_PREVIEW_MAX_BYTES ? 'image' : 'download';
  }
  if (mime.startsWith('video/') || VIDEO_EXTENSIONS.has(ext)) {
    return part.sizeBytes <= MEDIA_PREVIEW_MAX_BYTES ? 'video' : 'download';
  }
  if (mime.startsWith('audio/') || AUDIO_EXTENSIONS.has(ext)) {
    return part.sizeBytes <= MEDIA_PREVIEW_MAX_BYTES ? 'audio' : 'download';
  }
  if (mime === 'application/pdf' || ext === 'pdf') {
    return part.sizeBytes <= MEDIA_PREVIEW_MAX_BYTES ? 'pdf' : 'download';
  }
  return 'download';
}

/** True when the type could preview but the size limit blocks it. */
export function previewBlockedBySize(part: AttachmentPart): boolean {
  if (previewKind(part) !== 'download') return false;
  const mime = part.mimeType.toLowerCase().split(';')[0].trim();
  const ext = extension(part.filename);
  if (mime === 'image/svg+xml' || ext === 'svg') return false;
  const textLike = mime === 'text/markdown' || mime === 'text/plain'
    || mime === 'application/json' || mime === 'text/csv' || TEXT_EXTENSIONS.has(ext);
  const imageLike = part.type === 'image' || mime.startsWith('image/')
    || IMAGE_EXTENSIONS.has(ext);
  const mediaLike = mime.startsWith('video/') || mime.startsWith('audio/')
    || mime === 'application/pdf' || VIDEO_EXTENSIONS.has(ext)
    || AUDIO_EXTENSIONS.has(ext) || ext === 'pdf';
  return (textLike && part.sizeBytes > TEXT_PREVIEW_MAX_BYTES)
    || (imageLike && part.sizeBytes > IMAGE_PREVIEW_MAX_BYTES)
    || (mediaLike && part.sizeBytes > MEDIA_PREVIEW_MAX_BYTES);
}

/** Short type label for the card meta line, e.g. `Markdown`, `PNG`, `PDF`. */
export function attachmentTypeLabel(part: AttachmentPart): string {
  const kind = previewKind(part);
  if (kind === 'markdown') return 'Markdown';
  const ext = extension(part.filename);
  if (ext) return ext.toUpperCase();
  const mime = part.mimeType.toLowerCase();
  if (mime.startsWith('image/')) return 'Hình';
  if (mime.startsWith('video/')) return 'Video';
  if (mime.startsWith('audio/')) return 'Audio';
  if (mime.startsWith('text/')) return 'Text';
  return 'File';
}
