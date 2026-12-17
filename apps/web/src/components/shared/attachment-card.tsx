import { useCallback, useEffect, useRef, useState } from 'react';
import { formatBytes } from '@/lib/format';
import {
  attachmentTypeLabel, previewBlockedBySize, previewKind,
  IMAGE_PREVIEW_MAX_BYTES, TEXT_PREVIEW_MAX_BYTES, type AttachmentPart,
} from '@/lib/attachment-preview';
import { MarkdownPreview, markdownExcerpt } from './markdown-preview';
import { cn } from '@/lib/utils';

/**
 * Compact attachment card with bounded preview (M8.6 PR2).
 * Content is fetched lazily (when scrolled into view) through the
 * authorised download endpoint with the auth header, held only in
 * browser memory, and object URLs are revoked on unmount — which the
 * caller triggers on conversation switch / logout via `key`. A
 * revoked grant therefore blocks the very next fetch. Types/sizes
 * outside the preview policy render download-only.
 */
type LoadState = 'idle' | 'loading' | 'ready' | 'error';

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

export function AttachmentCard({ part, onDownload }: {
  part: AttachmentPart;
  onDownload: (id: string) => Promise<Blob>;
}) {
  const kind = previewKind(part);
  const previewable = kind !== 'download';
  const [state, setState] = useState<LoadState>('idle');
  const [text, setText] = useState<string | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'preview' | 'source'>('preview');
  const blobRef = useRef<Blob | null>(null);
  const urlRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const startedRef = useRef(false);

  const load = useCallback(async () => {
    if (startedRef.current) return;
    startedRef.current = true;
    setState('loading');
    try {
      const blob = await onDownload(part.assetId);
      blobRef.current = blob;
      const limit = kind === 'image' ? IMAGE_PREVIEW_MAX_BYTES : TEXT_PREVIEW_MAX_BYTES;
      if (blob.size > limit) throw new Error('oversize');
      if (kind === 'image') {
        if (blob.type && (!blob.type.startsWith('image/') || blob.type.includes('svg'))) {
          throw new Error('not-image');
        }
        const url = URL.createObjectURL(blob);
        urlRef.current = url;
        setImageUrl(url);
      } else {
        const content = typeof blob.text === 'function'
          ? await blob.text()
          : await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ''));
            reader.onerror = () => reject(reader.error);
            reader.readAsText(blob);
          });
        if (content.includes('\0')) throw new Error('binary');
        setText(content);
      }
      setState('ready');
    } catch {
      setState('error');
    }
  }, [kind, onDownload, part.assetId]);

  // Lazy: fetch only when the card scrolls into view (images/text).
  useEffect(() => {
    if (!previewable) return;
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') { void load(); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        void load();
      }
    }, { rootMargin: '200px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [load, previewable]);

  // Revoke the in-memory object URL on unmount (thread switch/logout).
  useEffect(() => () => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    blobRef.current = null;
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  async function download() {
    try {
      const blob = blobRef.current ?? await onDownload(part.assetId);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url; link.download = part.filename; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { setState('error'); }
  }

  const meta = `${attachmentTypeLabel(part)} · ${formatBytes(part.sizeBytes)}`;
  const excerpt = text !== null
    ? (kind === 'markdown' ? markdownExcerpt(text) : text.replace(/\s+/g, ' ').trim().slice(0, 220))
    : null;

  return (
    <div ref={rootRef}
      className="w-full min-w-0 max-w-[420px] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-3)] shadow-[var(--shadow-xs)]">
      <div className="flex items-center gap-[var(--space-3)]">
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
      </div>

      {kind === 'image' && state === 'ready' && imageUrl ? (
        <button type="button" onClick={() => setOpen(true)} aria-label={`Phóng to ${part.filename}`}
          className="mt-[var(--space-3)] block w-full overflow-hidden rounded-[var(--radius-md)]">
          <img src={imageUrl} alt={part.filename} loading="lazy"
            className="max-h-64 w-full object-contain bg-[var(--bg-subtle)]" />
        </button>
      ) : null}
      {(kind === 'markdown' || kind === 'text') && state === 'ready' && excerpt ? (
        <p className="mt-[var(--space-2)] line-clamp-3 text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
          {excerpt}
        </p>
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

      <div className="mt-[var(--space-2)] flex flex-wrap gap-[var(--space-2)]">
        {previewable && state === 'ready' ? (
          <button type="button" onClick={() => setOpen(true)}
            className="min-h-11 rounded-[var(--radius-md)] bg-[var(--action-secondary)] px-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--primary-900)] hover:bg-[var(--action-secondary-hover)]">
            {kind === 'image' ? 'Phóng to' : 'Xem trước'}
          </button>
        ) : null}
        <button type="button" onClick={() => void download()}
          className="min-h-11 rounded-[var(--radius-md)] px-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--primary-900)] underline hover:bg-[var(--bg-hover)]">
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
              {kind === 'image' && imageUrl ? (
                <img src={imageUrl} alt={part.filename}
                  className="mx-auto max-h-[70dvh] w-auto max-w-full rounded-[var(--radius-md)] object-contain" />
              ) : text !== null && tab === 'preview' && kind === 'markdown' ? (
                <MarkdownPreview source={text} />
              ) : text !== null ? (
                <pre className="whitespace-pre-wrap break-words font-[family-name:var(--font-mono)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">
                  {text}
                </pre>
              ) : null}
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
