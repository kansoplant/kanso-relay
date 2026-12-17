import { useState } from 'react';
import type { SearchResult } from '@kanso-relay/shared';
import { useApi } from '@/lib/auth';
import { searchMetadata } from '@/lib/viewer-api';
/** Metadata search: directory/thread/document metadata the caller may see. */
export function SearchPanel({ onOpenThread, onOpenDirectory }: {
  onOpenThread?: (threadId: string, mode: 'messages' | 'monitor') => void;
  onOpenDirectory?: (id: string) => void;
}) {
  const api = useApi();
  const [q, setQ] = useState(''); const [rows, setRows] = useState<SearchResult[] | null>(null);
  const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(false);
  const run = async () => { if (q.trim().length < 2) { setRows([]); return; }
    setLoading(true); setError(null);
    try { setRows((await searchMetadata(api, q.trim())).data); }
    catch (e) { setError(e instanceof Error ? e.message : 'Không tìm được'); }
    finally { setLoading(false); } };
  return <div>
    <div className="flex gap-[var(--space-2)]">
      <input aria-label="Tìm metadata" value={q} onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') void run(); }}
        placeholder="Tìm danh bạ, hội thoại, tài liệu"
        className="min-w-0 flex-1 rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-canvas)] px-[var(--space-3)] py-[var(--space-2)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]" />
      <button type="button" onClick={() => void run()}
        className="min-h-11 rounded-[var(--radius-md)] bg-[var(--action-primary)] px-[var(--space-3)] font-semibold text-[var(--text-inverse)]">Tìm</button>
    </div>
    <p className="mt-[var(--space-1)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
      Chỉ metadata bạn được thấy; không tìm nội dung tin nhắn.</p>
    {loading ? <p role="status" className="mt-[var(--space-2)] text-[var(--text-secondary)]">Đang tìm…</p> : null}
    {error ? <p role="alert" className="mt-[var(--space-2)] text-[var(--status-error)]">{error}</p> : null}
    {rows !== null && !loading ? rows.length === 0
      ? <p className="mt-[var(--space-2)] text-[var(--text-secondary)]">Không có kết quả metadata phù hợp.</p>
      : <ul className="mt-[var(--space-2)] divide-y divide-[var(--bg-subtle)]">{rows.map((r) =>
        <li key={`${r.kind}:${r.id}`}>
          <button type="button"
            disabled={r.kind === 'directory' ? !onOpenDirectory : !r.threadId || !onOpenThread}
            onClick={() => r.kind === 'directory'
              ? onOpenDirectory?.(r.id)
              : r.threadId && onOpenThread?.(r.threadId, r.mode ?? 'messages')}
            className="w-full py-[var(--space-2)] text-left disabled:cursor-default">
            <strong className="block truncate text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">{r.title}</strong>
            <span className="block truncate text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">{r.subtitle}</span>
          </button></li>)}</ul> : null}
  </div>;
}
