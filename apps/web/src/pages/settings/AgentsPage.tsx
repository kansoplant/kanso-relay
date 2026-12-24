import { useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PageEmpty, PageError, PageLoading } from '@/components/page-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useApiOptional } from '@/lib/auth';
import {
  createIdentityApi, type IdentityApi, type SettingsAgent,
} from '@/lib/identity-api';
import { AgentDetailDialog } from './AgentDetailDialog';
import { CreateAgentDialog } from './CreateAgentDialog';
import { StepUpDialog } from './StepUpDialog';
import { useAgents } from './use-agents';

export interface AgentsPageProps {
  /** Injected identity client for tests; defaults to the session client. */
  api?: IdentityApi;
}

const cardCls =
  'flex min-w-0 flex-wrap items-center gap-[var(--space-3)] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)] shadow-[var(--shadow-xs)]';
const metaCls =
  'text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]';

/**
 * Settings > Agent và mã (S2, Owner-only): agent list with
 * create/suspend/reactivate, detail dialog for token issue/
 * rotate/revoke. No token count or search in v1 (no API source).
 * The menu is hidden for Admin; the server still enforces
 * Owner-only on every endpoint.
 */
export function AgentsPage({ api: injected }: AgentsPageProps) {
  const session = useApiOptional();
  const api = useMemo(
    () => injected ?? (session ? createIdentityApi(session) : null),
    [injected, session],
  );
  if (!api) throw new Error('AgentsPage needs an identity api or an AuthProvider session');
  return <AgentsPageInner api={api} />;
}

function AgentsPageInner({ api }: { api: IdentityApi }) {
  const state = useAgents(api);
  const [createOpen, setCreateOpen] = useState(false);
  const [detailAgent, setDetailAgent] = useState<SettingsAgent | null>(null);
  const [suspendTarget, setSuspendTarget] =
    useState<SettingsAgent | null>(null);
  const liveDetail = detailAgent
    ? state.agents.find((a) => a.id === detailAgent.id) ?? detailAgent
    : null;
  const hasData = state.agents.length > 0;

  return (
    <section className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-[var(--space-5)]">
      <header className="flex flex-wrap items-start justify-between gap-[var(--space-3)]">
        <div className="min-w-0">
          <h2 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">
            Agent và mã
          </h2>
          <p className="mt-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
            Quản lý agent và mã truy cập của chúng. Chỉ Chủ sở hữu mới thấy và dùng được mục này; mã cấp tại đây chỉ dùng để nhắn tin.
          </p>
        </div>
        <Button onClick={() => setCreateOpen(true)}>Tạo agent</Button>
      </header>

      {state.notice && (
        <p role="status" className="rounded-[var(--radius-md)] bg-[var(--status-success-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-success)]">
          {state.notice}
        </p>
      )}
      {state.error && hasData && (
        <p role="alert" className="rounded-[var(--radius-md)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]">
          {state.error}
        </p>
      )}

      {state.loading && !hasData ? (
        <PageLoading label="Đang tải danh sách agent" />
      ) : state.error && !hasData ? (
        <PageError
          title="Không tải được danh sách agent"
          message={state.error}
          onRetry={() => void state.load()}
        />
      ) : (
        <div>
          <h3 className="mb-[var(--space-2)] text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] font-semibold text-[var(--text-primary)]">
            Agent ({state.total})
          </h3>
          {!hasData ? (
            <PageEmpty title="Chưa có agent nào">
              <p className={metaCls}>
                Bấm “Tạo agent” để tạo agent đầu tiên, rồi cấp mã truy cập trong màn chi tiết.
              </p>
            </PageEmpty>
          ) : (
            <ul className="flex flex-col gap-[var(--space-2)]">
              {state.agents.map((agent) => (
                <li key={agent.id} className={cardCls}>
                  <div className="min-w-0 flex-1 basis-40">
                    <p className="truncate text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--text-primary)]">
                      {agent.displayName ?? agent.handle}
                    </p>
                    <p className={`${metaCls} break-all`}>{agent.handle}</p>
                  </div>
                  <Badge
                    variant={agent.status === 'active' ? 'success' : 'warning'}
                    dot
                  >
                    {agent.status === 'active' ? 'Đang hoạt động' : 'Đã tạm ngưng'}
                  </Badge>
                  <div className="flex flex-wrap gap-[var(--space-2)]">
                    <Button
                      size="sm" variant="outline"
                      aria-label={`Chi tiết agent ${agent.handle}`}
                      onClick={() => setDetailAgent(agent)}
                    >
                      Chi tiết & mã
                    </Button>
                    {agent.status === 'active' ? (
                      <Button
                        size="sm" variant="outline"
                        disabled={state.busyId !== null}
                        aria-label={`Tạm ngưng agent ${agent.handle}`}
                        onClick={() => setSuspendTarget(agent)}
                      >
                        Tạm ngưng
                      </Button>
                    ) : (
                      <Button
                        size="sm" variant="outline"
                        disabled={state.busyId !== null}
                        aria-label={`Kích hoạt lại agent ${agent.handle}`}
                        onClick={() => void state.reactivate(agent)}
                      >
                        Kích hoạt lại
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {state.agents.length < state.total && (
            <Button
              variant="outline"
              className="mt-[var(--space-3)]"
              disabled={state.busyId !== null}
              onClick={() => void state.loadMore()}
            >
              Tải thêm agent ({state.agents.length}/{state.total})
            </Button>
          )}
        </div>
      )}

      <CreateAgentDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreate={state.create}
      />
      <AgentDetailDialog
        api={api}
        agent={liveDetail}
        stepUp={state.stepUp}
        onClose={() => setDetailAgent(null)}
      />
      <StepUpDialog
        open={state.stepUp.open}
        onClose={state.stepUp.cancel}
        onSubmit={state.stepUp.submit}
      />
      <ConfirmDialog
        open={suspendTarget !== null}
        title="Tạm ngưng agent này?"
        description={suspendTarget
          ? `Mọi mã của ${suspendTarget.handle} sẽ bị từ chối xác thực ngay cho tới khi kích hoạt lại. Agent không bị xoá và lịch sử vẫn được giữ.`
          : ''}
        confirmLabel="Tạm ngưng agent"
        onCancel={() => setSuspendTarget(null)}
        onConfirm={async () => {
          if (suspendTarget) await state.suspend(suspendTarget);
          setSuspendTarget(null);
        }}
      />
    </section>
  );
}
