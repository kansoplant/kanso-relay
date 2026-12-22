import { useCallback, useEffect, useRef, useState } from 'react';
import {
  IMAGE_PREVIEW_MAX_BYTES, MEDIA_PREVIEW_MAX_BYTES, TEXT_PREVIEW_MAX_BYTES,
  type AttachmentPart, type PreviewKind,
} from './attachment-preview';

export type AttachmentLoadState = 'idle' | 'loading' | 'ready' | 'error';

/**
 * Bounded attachment preview loading (M8.6 PR2).
 *
 * Content is fetched lazily (when scrolled into view) through the
 * authorised download endpoint with the auth header and held only in
 * browser memory. Object-URL lifetime is tied to the component:
 * unmount — conversation switch, logout, or the card being reused
 * for another asset — revokes the preview URL and bumps a generation
 * counter, so a fetch resolving after unmount creates no object URL,
 * sets no state and triggers no download. Nothing fetched for a
 * thread/session the user already left can leak past the switch. A
 * revoked grant therefore blocks the very next fetch.
 */
export function useAttachmentPreview(
  part: AttachmentPart,
  kind: PreviewKind,
  onDownload: (id: string) => Promise<Blob>,
  options: { lazyInline?: boolean } = {},
) {
  const previewable = kind === 'markdown' || kind === 'text' || kind === 'image';
  const [state, setState] = useState<AttachmentLoadState>('idle');
  const [text, setText] = useState<string | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [viewerUrl, setViewerUrl] = useState<string | null>(null);
  const [viewerState, setViewerState] = useState<AttachmentLoadState>('idle');
  const blobRef = useRef<Blob | null>(null);
  const urlRef = useRef<string | null>(null);
  const viewerUrlRef = useRef<string | null>(null);
  const viewerStartedRef = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const startedRef = useRef(false);
  // Bumped on unmount; async work captures it and bails out if stale.
  const generationRef = useRef(0);

  const load = useCallback(async () => {
    if (startedRef.current) return;
    startedRef.current = true;
    const generation = generationRef.current;
    const stale = () => generation !== generationRef.current;
    setState('loading');
    try {
      const blob = await onDownload(part.assetId);
      if (stale()) return; // unmounted mid-fetch: no URL, no state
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
        if (stale()) return;
        if (content.includes('\0')) throw new Error('binary');
        setText(content);
      }
      setState('ready');
    } catch {
      if (!stale()) setState('error');
    }
  }, [kind, onDownload, part.assetId]);

  // Lazy: fetch only when the card scrolls into view (images/text).
  useEffect(() => {
    // File rail rows pass lazyInline:false — no fetch/preview until
    // the viewer modal is opened by an explicit click.
    if (!previewable || options.lazyInline === false) return;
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
  }, [load, previewable, options.lazyInline]);

  // On unmount (thread switch/logout/asset change): invalidate any
  // in-flight fetch so it cannot create a URL after cleanup ran, and
  // revoke the preview object URL if one was already created. This
  // effect is declared after the lazy-load effect so that on a
  // StrictMode remount the generation bump lands before load reruns.
  useEffect(() => () => {
    generationRef.current += 1;
    startedRef.current = false; // a StrictMode remount may load again
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
    if (viewerUrlRef.current) URL.revokeObjectURL(viewerUrlRef.current);
    viewerUrlRef.current = null;
    viewerStartedRef.current = false;
    blobRef.current = null;
  }, []);

  const download = useCallback(async () => {
    const generation = generationRef.current;
    try {
      const blob = blobRef.current ?? await onDownload(part.assetId);
      // Unmounted while fetching: do not create a URL or trigger a
      // download for a thread/session the user already left.
      if (generation !== generationRef.current) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url; link.download = part.filename; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      if (generation === generationRef.current) setState('error');
    }
  }, [onDownload, part.assetId, part.filename]);

  // Video/audio/PDF: fetch only when the modal opens (click), never
  // lazily inline — a 50 MiB clip must not download on scroll.
  const loadViewer = useCallback(async () => {
    if (viewerStartedRef.current) return;
    viewerStartedRef.current = true;
    const generation = generationRef.current;
    setViewerState('loading');
    try {
      const blob = blobRef.current ?? await onDownload(part.assetId);
      if (generation !== generationRef.current) return;
      if (blob.size > MEDIA_PREVIEW_MAX_BYTES) throw new Error('oversize');
      blobRef.current = blob;
      const url = URL.createObjectURL(blob);
      viewerUrlRef.current = url;
      setViewerUrl(url);
      setViewerState('ready');
    } catch {
      if (generation === generationRef.current) setViewerState('error');
    }
  }, [onDownload, part.assetId]);

  return { state, text, imageUrl, viewerUrl, viewerState, load, loadViewer, rootRef, download };
}
