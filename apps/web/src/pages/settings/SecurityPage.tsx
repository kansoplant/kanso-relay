import { useMemo } from 'react';
import { PageError, PageLoading } from '@/components/page-state';
import { useApiOptional } from '@/lib/auth';
import { createIdentityApi, type IdentityApi } from '@/lib/identity-api';
import { AllowlistSection } from './AllowlistSection';
import { FallbackCard, SessionPolicyCard } from './SecurityStatusCards';
import { StepUpDialog } from './StepUpDialog';
import { useSecurity } from './use-security';
import { SETTINGS_CONTENT_CLASS } from './settings-layout';

export interface SecurityPageProps {
  api?: IdentityApi;
}

const bodyCls =
  'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]';
/** Mobile grouped-card section label (export: uppercase 12/14). */
const groupLabelCls =
  'text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-semibold tracking-[var(--tracking-wide)] text-[var(--text-secondary)] uppercase lg:hidden';

/**
 * Settings > Bảo mật hệ thống (visual S3, plan mục 3,
 * Owner-only): directional agent allowlist (default-open)
 * first, then read-only kv_ fallback, then chốt session
 * policy — the export order, on desktop and mobile alike.
 * Mobile keeps the real desktop functions in grouped-card
 * presentation; SSO/IP allowlist/HMAC from the mobile export
 * have no backend and are not rendered (Owner chốt
 * 24/12/2026). No fallback toggle/countdown exists.
 */
export function SecurityPage({ api: injected }: SecurityPageProps) {
  const session = useApiOptional();
  const api = useMemo(
    () => injected ?? (session ? createIdentityApi(session) : null),
    [injected, session],
  );
  if (!api) throw new Error('SecurityPage needs an identity api or session');
  return <SecurityPageInner api={api} />;
}

function SecurityPageInner({ api }: { api: IdentityApi }) {
  const state = useSecurity(api);
  const hasData = state.status !== null;

  return (
    <section className={`flex ${SETTINGS_CONTENT_CLASS} flex-col gap-[var(--space-5)]`}>
      <header>
        <h2 className="text-[length:var(--text-title-md)] leading-[var(--leading-title-md)] font-semibold text-[var(--text-primary)]">
          Bảo mật hệ thống
        </h2>
        <p className={`mt-[var(--space-1)] ${bodyCls}`}>
          Danh sách cho phép nhắn tin, chính sách phiên và trạng thái mã
          dự phòng. Chỉ Chủ sở hữu mới thấy và dùng được mục này.
        </p>
      </header>

      {state.notice && (
        <p role="status" className="rounded-[var(--radius-sm)] bg-[var(--status-success-bg)] p-[var(--space-3)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--status-success)]">
          {state.notice}
        </p>
      )}
      {state.error && hasData && (
        <p role="alert" className="rounded-[var(--radius-sm)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--status-error)]">
          {state.error}
        </p>
      )}

      {state.loading && !hasData ? (
        <PageLoading label="Đang tải Bảo mật hệ thống" />
      ) : state.error && !hasData ? (
        <PageError
          title="Không tải được Bảo mật hệ thống"
          message={state.error}
          onRetry={() => void state.load()}
        />
      ) : state.status && (
        <>
          <AllowlistSection state={state} />

          <div className="flex flex-col gap-[var(--space-2)]">
            <p className={groupLabelCls}>Mã dự phòng</p>
            <FallbackCard status={state.status} />
          </div>

          <div className="flex flex-col gap-[var(--space-2)]">
            <p className={groupLabelCls}>Xác thực &amp; phiên</p>
            <SessionPolicyCard status={state.status} />
          </div>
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
