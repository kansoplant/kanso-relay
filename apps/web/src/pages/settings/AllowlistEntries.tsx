import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { SettingsAllowlistEntry } from '@/lib/identity-api';

const bodyCls =
  'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]';

/**
 * Duplicate-pair check notice for the add form: the verdict
 * comes from an exact backend pair query, so while it is
 * pending or failed the add stays disabled (never guess from
 * the loaded page).
 */
export function PairCheckNotice({
  status, onRetry,
}: {
  status: 'checking' | 'error';
  onRetry: () => void;
}) {
  return (
    <p role="status" className={bodyCls}>
      {status === 'error'
        ? 'Chưa kiểm tra được cặp agent này. '
        : 'Đang kiểm tra cặp agent này…'}
      {status === 'error' && (
        <Button type="button" size="sm" variant="outline" onClick={onRetry}>
          Kiểm tra lại
        </Button>
      )}
    </p>
  );
}

/**
 * Allowlist entry list (visual S3, plan mục 3): one divider
 * box like the export (rows px16 py12, mono handles), each
 * row one directional sender → recipient permission. A
 * sender's last row is badged with the consequence spelled
 * out — removing it widens access back to default-open.
 */
export function AllowlistEntries({
  entries, total, busy, onRemove, onLoadMore,
}: {
  entries: SettingsAllowlistEntry[];
  total: number;
  busy: boolean;
  onRemove: (entry: SettingsAllowlistEntry) => void;
  onLoadMore: () => void;
}) {
  if (entries.length === 0) {
    return (
      <div className="mt-[var(--space-3)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-4)] py-[var(--space-6)] text-center">
        <p className="text-[length:var(--text-title-sm)] leading-[var(--leading-title-sm)] font-semibold text-[var(--text-primary)]">
          Chưa có dòng cho phép nào
        </p>
        <p className={`mt-[var(--space-1)] ${bodyCls}`}>
          Mọi agent đang nhắn được nhau theo mặc định mở. Chỉ thêm
          dòng khi muốn giới hạn một agent gửi cụ thể.
        </p>
      </div>
    );
  }
  return (
    <>
      <ul className="mt-[var(--space-3)] divide-y divide-[var(--border-default)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)]">
        {entries.map((entry) => (
          <li
            key={entry.id}
            className="flex min-w-0 flex-wrap items-center gap-[var(--space-3)] px-[var(--space-4)] py-[var(--space-3)]"
          >
            <p className="min-w-0 flex-1 basis-48 break-normal [word-break:keep-all] font-mono text-[length:var(--text-mono-sm)] leading-[var(--leading-mono-sm)] font-semibold text-[var(--text-primary)]">
              {entry.senderHandle} → {entry.recipientHandle}
            </p>
            {entry.isLastForSender && (
              <Badge variant="warning">Dòng cuối — xoá sẽ mở rộng</Badge>
            )}
            <Button
              size="sm" variant="destructive-outline" disabled={busy}
              aria-label={`Xoá quyền ${entry.senderHandle} nhắn ${entry.recipientHandle}`}
              onClick={() => onRemove(entry)}
            >
              Xoá
            </Button>
          </li>
        ))}
      </ul>
      {entries.length < total && (
        <Button
          variant="outline" className="mt-[var(--space-3)]"
          disabled={busy} onClick={onLoadMore}
        >
          Tải thêm ({entries.length}/{total})
        </Button>
      )}
    </>
  );
}
