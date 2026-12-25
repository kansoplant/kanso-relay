import { Button } from '@/components/ui/button';
import {
  Table, TableBody, TableCell, TableEmptyRow, TableHead, TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { SettingsAuditEntry } from '@/lib/identity-api';
import {
  auditActionLabel, auditActorKind, auditActorLabel, formatAuditTime,
} from './audit-helpers';

const bodyCls =
  'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]';
const monoCls =
  'font-mono text-[length:var(--text-mono-sm)] leading-[var(--leading-mono-sm)]';

function targetText(row: SettingsAuditEntry): string {
  return `${row.targetType ?? '—'}${row.targetId ? ` · ${row.targetId}` : ''}`;
}

/**
 * Audit results (visual S3, plan mục 4): desktop table inside
 * a radius-12 card (subtle header, cells px16 py12, tabular
 * local time `21/12 08:14:22`, Vietnamese action label with
 * the raw code kept underneath, mono target) with a card
 * footer; mobile compact radius-12 cards, also keeping the
 * full raw actor copyable under the friendly label. No
 * outcome column and no group badge — neither has a backend.
 * Table from lg; cards below (the 240px Settings menu
 * leaves too little width at 768–1023, same as Members S2).
 */
export function AuditResults({
  rows, loadedCount, total, busy, onLoadMore,
}: {
  /** Rows after the client search over loaded data. */
  rows: SettingsAuditEntry[];
  loadedCount: number;
  total: number;
  busy: boolean;
  onLoadMore: () => void;
}) {
  return (
    <>
      <div className="hidden overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] lg:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Thời gian</TableHead>
              <TableHead>Người thực hiện</TableHead>
              <TableHead>Hành động</TableHead>
              <TableHead>Đối tượng</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableEmptyRow colSpan={4}>
                Không có dòng nào khớp trong dữ liệu đã tải.
              </TableEmptyRow>
            ) : rows.map((row) => (
              <TableRow key={row.id} className="hover:bg-[var(--bg-hover)]">
                <TableCell className="whitespace-nowrap tabular-nums">
                  {formatAuditTime(row.createdAt)}
                </TableCell>
                <TableCell>
                  <span className="block text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-semibold text-[var(--text-primary)]">
                    {auditActorLabel(row.actor)}
                  </span>
                  <span className={bodyCls}>
                    ({auditActorKind(row.actor)})
                  </span>
                  <span className={`${monoCls} block break-all text-[var(--text-muted)]`} title={row.actor}>
                    {row.actor}
                  </span>
                </TableCell>
                <TableCell>
                  <span className="block text-[var(--text-primary)]">
                    {auditActionLabel(row.action)}
                  </span>
                  {auditActionLabel(row.action) !== row.action && (
                    <span className={`${monoCls} text-[var(--text-secondary)]`}>
                      {row.action}
                    </span>
                  )}
                </TableCell>
                <TableCell className={`${monoCls} break-all`}>
                  {targetText(row)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <div className="flex flex-wrap items-center justify-between gap-[var(--space-3)] border-t border-[var(--border-default)] px-[var(--space-4)] py-[var(--space-3)]">
          <p className={bodyCls}>
            Hiển thị {rows.length} trong {total} bản ghi
            {loadedCount < total
              ? ` (đã tải ${loadedCount}, mới nhất trước)` : ''}
          </p>
          {loadedCount < total && (
            <Button
              variant="outline" size="sm" disabled={busy}
              onClick={onLoadMore}
            >
              Tải thêm ({loadedCount}/{total})
            </Button>
          )}
        </div>
      </div>

      <ul className="flex flex-col gap-[var(--space-2)] lg:hidden">
        {rows.length === 0 ? (
          <li className="rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)]">
            <p className={bodyCls}>
              Không có dòng nào khớp trong dữ liệu đã tải.
            </p>
          </li>
        ) : rows.map((row) => (
          <li
            key={row.id}
            className="rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-3)]"
          >
            <p className="flex min-w-0 flex-wrap items-baseline justify-between gap-[var(--space-2)]">
              <span className="min-w-0 break-all text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-semibold text-[var(--text-primary)]">
                {auditActorLabel(row.actor)}
              </span>
              <span className={`${bodyCls} whitespace-nowrap tabular-nums`}>
                {formatAuditTime(row.createdAt)}
              </span>
            </p>
            {auditActorLabel(row.actor) !== row.actor && (
              <p
                className={`${monoCls} mt-[var(--space-1)] break-all text-[var(--text-muted)]`}
                title={row.actor}
              >
                {row.actor}
              </p>
            )}
            <p className="mt-[var(--space-1)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-primary)]">
              {auditActionLabel(row.action)}
            </p>
            <p className={`${monoCls} mt-[var(--space-1)] break-all text-[var(--text-secondary)]`}>
              {row.action} · {targetText(row)}
            </p>
          </li>
        ))}
      </ul>
      {loadedCount < total && (
        <Button
          variant="outline" className="lg:hidden" disabled={busy}
          onClick={onLoadMore}
        >
          Tải thêm ({loadedCount}/{total})
        </Button>
      )}
    </>
  );
}
