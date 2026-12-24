import { useMemo } from 'react';
import { PageEmpty, PageError, PageLoading } from '@/components/page-state';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { useApiOptional } from '@/lib/auth';
import { createIdentityApi, type IdentityApi } from '@/lib/identity-api';
import { StepUpDialog } from './StepUpDialog';
import { useAudit, type AuditFilterState } from './use-audit';

export interface AuditPageProps {
  api?: IdentityApi;
}

const bodyCls =
  'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]';
const cardCls =
  'rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)] shadow-[var(--shadow-xs)]';

const TEXT_FILTERS: Array<{
  key: keyof AuditFilterState; label: string; placeholder: string;
}> = [
  { key: 'actor', label: 'Người / agent thực hiện', placeholder: 'vd muse-hanah' },
  { key: 'action', label: 'Hành động', placeholder: 'vd allowlist.add' },
  { key: 'targetType', label: 'Loại đối tượng', placeholder: 'vd allowlist' },
  { key: 'targetId', label: 'Mã đối tượng', placeholder: 'UUID đối tượng' },
];

/**
 * Settings > Nhật ký kiểm toán (S3a, Owner + Admin read):
 * time / actor / action / target only — no outcome column and
 * no message content. Exact-match filters; no keyword search
 * in v1. Table on desktop, stacked cards on mobile.
 */
export function AuditPage({ api: injected }: AuditPageProps) {
  const session = useApiOptional();
  const api = useMemo(
    () => injected ?? (session ? createIdentityApi(session) : null),
    [injected, session],
  );
  if (!api) throw new Error('AuditPage needs an identity api or session');
  return <AuditPageInner api={api} />;
}

function AuditPageInner({ api }: { api: IdentityApi }) {
  const state = useAudit(api);
  const hasData = state.rows.length > 0;
  const set = (key: keyof AuditFilterState, value: string) =>
    state.setFilters((prev) => ({ ...prev, [key]: value }));

  return (
    <section className="mx-auto flex w-full max-w-4xl min-w-0 flex-col gap-[var(--space-5)]">
      <header>
        <h2 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">
          Nhật ký kiểm toán
        </h2>
        <p className={`mt-[var(--space-1)] ${bodyCls}`}>
          Thời gian, người/agent thực hiện, hành động và đối tượng.
          Nhật ký không chứa nội dung tin nhắn. Chủ sở hữu và Quản trị đọc được.
        </p>
      </header>

      <form
        className={`${cardCls} flex flex-col gap-[var(--space-3)]`}
        onSubmit={(event) => {
          event.preventDefault();
          void state.applyFilters();
        }}
      >
        <div className="grid gap-[var(--space-3)] sm:grid-cols-2 lg:grid-cols-3">
          {TEXT_FILTERS.map(({ key, label, placeholder }) => (
            <FormField key={key} label={label}>
              {(field) => (
                <Input
                  {...field}
                  value={state.filters[key]}
                  placeholder={placeholder}
                  onChange={(e) => set(key, e.target.value)}
                />
              )}
            </FormField>
          ))}
          <FormField label="Từ thời điểm">
            {(field) => (
              <Input
                {...field} type="datetime-local"
                value={state.filters.from}
                onChange={(e) => set('from', e.target.value)}
              />
            )}
          </FormField>
          <FormField label="Đến thời điểm">
            {(field) => (
              <Input
                {...field} type="datetime-local"
                value={state.filters.to}
                onChange={(e) => set('to', e.target.value)}
              />
            )}
          </FormField>
        </div>
        <div className="flex flex-wrap gap-[var(--space-2)]">
          <Button type="submit" disabled={state.loading || state.busy}>
            Lọc nhật ký
          </Button>
          <Button
            type="button" variant="outline"
            disabled={state.loading || state.busy}
            onClick={() => void state.clearFilters()}
          >
            Xoá bộ lọc
          </Button>
        </div>
      </form>

      {state.error && hasData && (
        <p role="alert" className="rounded-[var(--radius-md)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]">
          {state.error}
        </p>
      )}

      {state.loading && !hasData ? (
        <PageLoading label="Đang tải Nhật ký kiểm toán" />
      ) : state.error && !hasData ? (
        <PageError
          title="Không tải được Nhật ký kiểm toán"
          message={state.error}
          onRetry={() => void state.retry()}
        />
      ) : !hasData ? (
        <PageEmpty title="Không có dòng nhật ký nào khớp">
          <p className={bodyCls}>
            Thử xoá bộ lọc hoặc nới khoảng thời gian.
          </p>
        </PageEmpty>
      ) : (
        <>
          <p className={bodyCls}>
            {state.rows.length}/{state.total} dòng, mới nhất trước.
          </p>
          <div className="hidden overflow-x-auto md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Thời gian</TableHead>
                  <TableHead>Người / agent</TableHead>
                  <TableHead>Hành động</TableHead>
                  <TableHead>Đối tượng</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {state.rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>
                      {new Date(row.createdAt).toLocaleString('vi-VN')}
                    </TableCell>
                    <TableCell>{row.actor}</TableCell>
                    <TableCell>{row.action}</TableCell>
                    <TableCell>
                      {row.targetType ?? '—'}
                      {row.targetId ? ` · ${row.targetId}` : ''}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <ul className="flex flex-col gap-[var(--space-2)] md:hidden">
            {state.rows.map((row) => (
              <li key={row.id} className={cardCls}>
                <p className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--text-primary)]">
                  {row.action}
                </p>
                <p className={bodyCls}>
                  {new Date(row.createdAt).toLocaleString('vi-VN')} ·{' '}
                  {row.actor}
                </p>
                <p className={`${bodyCls} break-all`}>
                  {row.targetType ?? '—'}
                  {row.targetId ? ` · ${row.targetId}` : ''}
                </p>
              </li>
            ))}
          </ul>
          {state.rows.length < state.total && (
            <Button
              variant="outline" disabled={state.busy}
              onClick={() => void state.loadMore()}
            >
              Tải thêm ({state.rows.length}/{state.total})
            </Button>
          )}
        </>
      )}

      <StepUpDialog
        open={state.stepUp.open}
        onClose={state.stepUp.cancel}
        onSubmit={state.stepUp.submit}
      />
    </section>
  );
}
