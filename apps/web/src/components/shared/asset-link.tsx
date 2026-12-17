import { useState } from 'react';
import type { MessagePart } from '@kanso-relay/shared';

/** Authorised asset download link (file/image part). */
export function AssetLink({ part, onDownload }: {
  part: Extract<MessagePart, { type: 'file' | 'image' }>;
  onDownload: (id: string) => Promise<Blob>;
}) {
  const [error, setError] = useState<string | null>(null);
  async function download() {
    try {
      const blob = await onDownload(part.assetId);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url; link.download = part.filename; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { setError('Download unavailable'); }
  }
  return (
    <div className="flex items-center gap-2">
      <button type="button" onClick={download} className="min-h-11 underline">{part.filename}</button>
      <small className="text-[var(--text-muted)]">{Math.ceil(part.sizeBytes / 1024)} KB</small>
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
