import { PageEmpty } from '@/components/page-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { SettingsAllowlistEntry } from '@/lib/identity-api';

const cardCls =
  'rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)] shadow-[var(--shadow-xs)]';
const bodyCls =
  'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]';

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
 * Allowlist entry list (S3a): each row is one directional
 * sender → recipient permission. A sender's last row is badged
 * because removing it widens access back to default-open.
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
      <div className="mt-[var(--space-3)]">
        <PageEmpty title="Chưa có dòng cho phép nào">
          <p className={bodyCls}>
            Mọi agent đang nhắn được nhau theo mặc định mở. Chỉ thêm
            dòng khi muốn giới hạn một agent gửi cụ thể.
          </p>
        </PageEmpty>
      </div>
    );
  }
  return (
    <>
      <ul className="mt-[var(--space-3)] flex flex-col gap-[var(--space-2)]">
        {entries.map((entry) => (
          <li
            key={entry.id}
            className={`${cardCls} flex min-w-0 flex-wrap items-center gap-[var(--space-3)]`}
          >
            <p className="min-w-0 flex-1 basis-48 break-all text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--text-primary)]">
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
