import { useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PageError, PageLoading } from '@/components/page-state';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { useApiOptional } from '@/lib/auth';
import {
  createIdentityApi, type IdentityApi, type SettingsAgent,
} from '@/lib/identity-api';
import { AgentTokensDialog } from './AgentTokensPanel';
import { AgentsTable } from './AgentsTable';
import { CreateAgentDialog } from './CreateAgentDialog';
import { IssueCodePickerDialog } from './IssueCodePickerDialog';
import { StepUpDialog } from './StepUpDialog';
import { useAgents } from './use-agents';
import { filterAgents } from './visual-helpers';
import { SETTINGS_CONTENT_CLASS } from './settings-layout';

export interface AgentsPageProps {
  /** Injected identity client for tests; defaults to the session client. */
  api?: IdentityApi;
}

/**
 * Settings > Agent và mã (Owner mock 2026-12-26, Owner-only):
 * compact header with the primary "+ Cấp mã" button (picks an
 * agent, then opens its token detail to issue), short
 * description, client search over the loaded list only ("Tìm
 * trong danh sách đã tải", diacritic/case-insensitive on name +
 * handle, no new API, no N+1, clearing restores the loaded
 * list) beside the secondary "Tạo agent" action, one card per
 * agent with avatar/name/status badge, role-led subline
 * (role · @handle + code count, ≤2 lines) and
 * pause-play + detail icon actions, token detail modal (bottom
 * sheet on phones). The menu is hidden for Admin; the server
 * still enforces Owner-only on every endpoint.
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
  const [issuePickerOpen, setIssuePickerOpen] = useState(false);
  const [detailAgent, setDetailAgent] = useState<SettingsAgent | null>(null);
  const [suspendTarget, setSuspendTarget] =
    useState<SettingsAgent | null>(null);
  const [query, setQuery] = useState('');
  const liveDetail = detailAgent
    ? state.agents.find((a) => a.id === detailAgent.id) ?? detailAgent
    : null;
  const hasData = state.agents.length > 0;
  const agents = filterAgents(state.agents, query);
  const hasMore = state.agents.length < state.total;

  return (
    <section className={`flex ${SETTINGS_CONTENT_CLASS} flex-col gap-[var(--space-4)]`}>
      <header>
        <div className="flex items-center justify-between gap-[var(--space-3)]">
          <h2 className="min-w-0 text-[length:var(--text-title-lg)] leading-[var(--leading-title-lg)] font-semibold text-[var(--text-primary)]">
            Agent và mã
          </h2>
          <Button
            className="shrink-0"
            disabled={state.loading && !hasData}
            onClick={() => setIssuePickerOpen(true)}
          >
            <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
            Cấp mã
          </Button>
        </div>
        <p className="mt-[var(--space-2)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
          Quản lý danh sách agent A2A. Chạm biểu tượng chi tiết để
          xem và quản lý mã truy cập.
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
        <PageLoading label="Đang tải danh sách agent" />
      ) : state.error && !hasData ? (
        <PageError
          title="Không tải được danh sách agent"
          message={state.error}
          onRetry={() => void state.load()}
        />
      ) : (
        <>
          <div>
            <div className="flex flex-wrap items-center gap-[var(--space-2)]">
              <div className="min-w-[200px] flex-1 sm:max-w-[448px]">
                <SearchInput
                  label="Tìm trong danh sách đã tải"
                  hideLabel
                  placeholder="Tìm trong danh sách đã tải"
                  value={query}
                  onValueChange={setQuery}
                />
              </div>
              <Button
                variant="outline"
                className="shrink-0"
                onClick={() => setCreateOpen(true)}
              >
                Tạo agent
              </Button>
            </div>
            {hasMore && (
              <p className="mt-[var(--space-1)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">
                Đang tìm trong {state.agents.length} agent đã tải, tổng số {state.total}.
                Bấm “Tải thêm agent” để mở rộng phạm vi tìm.
              </p>
            )}
          </div>

          <div>
            <AgentsTable
              agents={agents}
              emptyTitle={!hasData
                ? 'Chưa có agent nào. Bấm “Tạo agent” để tạo agent đầu tiên, rồi cấp mã truy cập trong màn chi tiết.'
                : 'Không tìm thấy agent nào khớp trong danh sách đã tải.'}
              busyId={state.busyId}
              selectedId={liveDetail?.id ?? null}
              onDetail={setDetailAgent}
              onSuspend={setSuspendTarget}
              onReactivate={(agent) => void state.reactivate(agent)}
            />
            {hasMore && (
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

          {liveDetail && (
            <AgentTokensDialog
              key={liveDetail.id}
              api={api}
              agent={liveDetail}
              stepUp={state.stepUp}
              onClose={() => setDetailAgent(null)}
              onTokensChanged={state.refreshLoaded}
            />
          )}
        </>
      )}

      <IssueCodePickerDialog
        open={issuePickerOpen}
        agents={state.agents}
        onClose={() => setIssuePickerOpen(false)}
        onPick={(agent) => {
          setIssuePickerOpen(false);
          setDetailAgent(agent);
        }}
        onCreate={() => {
          setIssuePickerOpen(false);
          setCreateOpen(true);
        }}
      />
      <CreateAgentDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreate={state.create}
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
