import { useMemo, useState } from 'react';
import { PageEmpty, PageError, PageLoading } from '@/components/page-state';
import { useApiOptional } from '@/lib/auth';
import { createIdentityApi, type IdentityApi } from '@/lib/identity-api';
import { AuditFilters } from './AuditFilters';
import { AuditResults } from './AuditResults';
import { filterAuditRows } from './audit-helpers';
import { StepUpDialog } from './StepUpDialog';
import { useAudit } from './use-audit';
import { SETTINGS_CONTENT_CLASS } from './settings-layout';

export interface AuditPageProps {
  api?: IdentityApi;
}

const bodyCls =
  'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]';

/**
 * Settings > Nhật ký kiểm toán (visual S3, plan mục 4,
 * Owner + Admin read): compact main filter (client search
 * over loaded rows, exact action, Hôm nay/7/30 ngày preset
 * as a half-open local range), advanced exact filters on
 * demand, Vietnamese action labels (raw code kept), tabular
 * local time. No outcome column, no message content, no
 * fake today-count or group badge.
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
  const [query, setQuery] = useState('');
  const hasData = state.rows.length > 0;
  const visibleRows = filterAuditRows(state.rows, query);
  const busy = state.loading || state.busy;

  return (
    <section className={`flex ${SETTINGS_CONTENT_CLASS} flex-col gap-[var(--space-5)]`}>
      <header>
        <h2 className="text-[length:var(--text-title-md)] leading-[var(--leading-title-md)] font-semibold text-[var(--text-primary)]">
          Nhật ký kiểm toán
        </h2>
        <p className={`mt-[var(--space-1)] ${bodyCls}`}>
          Thời gian, người/agent thực hiện, hành động và đối tượng.
          Nhật ký không chứa nội dung tin nhắn. Chủ sở hữu và Quản trị đọc được.
        </p>
      </header>

      <AuditFilters
        query={query}
        onQueryChange={setQuery}
        preset={state.preset}
        action={state.action}
        advanced={state.advanced}
        onAdvancedChange={state.setAdvanced}
        busy={busy}
        loadedCount={state.rows.length}
        total={state.total}
        onApplyMain={(preset, action) =>
          void state.applyMain(preset, action)}
        onApplyAdvanced={() => void state.applyAdvanced()}
        onClear={() => {
          setQuery('');
          void state.clearFilters();
        }}
      />

      {state.error && hasData && (
        <p role="alert" className="rounded-[var(--radius-sm)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--status-error)]">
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
            Thử nới khoảng thời gian hoặc xoá bộ lọc nâng cao.
          </p>
        </PageEmpty>
      ) : (
        <AuditResults
          rows={visibleRows}
          loadedCount={state.rows.length}
          total={state.total}
          busy={state.busy}
          onLoadMore={() => void state.loadMore()}
        />
      )}

      <StepUpDialog
        open={state.stepUp.open}
        onClose={state.stepUp.cancel}
        onSubmit={state.stepUp.submit}
      />
    </section>
  );
}
