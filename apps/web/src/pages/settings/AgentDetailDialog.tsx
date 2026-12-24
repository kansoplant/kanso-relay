import { useState } from 'react';
import { AccessibleDialog } from '@/components/AccessibleDialog';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PageEmpty, PageError, PageLoading } from '@/components/page-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type {
  IdentityApi, SettingsAgent, SettingsAgentToken,
} from '@/lib/identity-api';
import { useAgentTokens } from './use-agent-tokens';
import type { StepUpCoordinator } from './use-step-up-coordinator';

export interface AgentDetailDialogProps {
  api: IdentityApi;
  agent: SettingsAgent | null;
  stepUp: StepUpCoordinator;
  onClose: () => void;
}

const metaCls =
  'text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]';

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('vi-VN');
}

const TOKEN_STATUS: Record<SettingsAgentToken['status'], {
  label: string; variant: 'success' | 'destructive' | 'warning';
}> = {
  active: { label: 'Đang hiệu lực', variant: 'success' },
  revoked: { label: 'Đã thu hồi', variant: 'destructive' },
  expired: { label: 'Đã hết hạn', variant: 'warning' },
};

/**
 * Agent detail (S2): token list (prefix/status/dates only — the
 * plaintext is never listed), issue/rotate with a one-time
 * display + copy + warning, revoke with consequence confirm.
 * Settings issues messaging tokens only; an existing admin-scope
 * token is labelled, cannot be rotated here (that would issue a
 * new admin token — use the legacy admin path), and can only be
 * revoked from Settings.
 */
export function AgentDetailDialog({
  api, agent, stepUp, onClose,
}: AgentDetailDialogProps) {
  const state = useAgentTokens(api, agent?.id ?? null, stepUp);
  const [rotateTarget, setRotateTarget] =
    useState<SettingsAgentToken | null>(null);
  const [revokeTarget, setRevokeTarget] =
    useState<SettingsAgentToken | null>(null);
  const [copied, setCopied] = useState(false);

  if (!agent) return null;
  const issued = state.issued;

  const copy = async () => {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.token);
    } catch {
      const area = document.createElement('textarea');
      area.value = issued.token;
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
    }
    setCopied(true);
  };

  return (
    <AccessibleDialog
      open
      size="lg"
      title={agent.displayName ?? agent.handle}
      description={`${agent.handle} · ${agent.status === 'active' ? 'Đang hoạt động' : 'Đã tạm ngưng'}`}
      onClose={onClose}
    >
      <div className="flex min-w-0 flex-col gap-[var(--space-4)]">
        {issued && (
          <div role="alert" className="rounded-[var(--radius-md)] border border-[var(--status-warning)] bg-[var(--status-warning-bg)] p-[var(--space-3)]">
            <p className="font-semibold text-[var(--text-primary)]">
              Lưu mã này ngay — mã chỉ hiện đúng một lần.
            </p>
            <p className={`${metaCls} mt-[var(--space-1)]`}>
              {issued.rotatedTokenId
                ? 'Mã cũ đã bị thu hồi. Mã mới bên dưới sẽ không hiện lại được; mất mã thì phải xoay mã khác.'
                : 'Sau khi đóng, hệ thống chỉ còn hiện tiền tố mã. Mất mã thì phải cấp hoặc xoay mã khác.'}
            </p>
            <div className="mt-[var(--space-2)] flex flex-col gap-[var(--space-2)] sm:flex-row sm:items-center">
              <code className="min-w-0 flex-1 break-all rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-2)] py-[var(--space-2)] font-mono text-xs text-[var(--text-primary)]">
                {issued.token}
              </code>
              <div className="flex shrink-0 flex-wrap gap-[var(--space-2)]">
                <Button size="sm" variant="outline" onClick={() => void copy()}>
                  {copied ? 'Đã sao chép' : 'Sao chép mã'}
                </Button>
                <Button size="sm" onClick={() => {
                  state.dismissIssued();
                  setCopied(false);
                }}>
                  Đã lưu — ẩn mã
                </Button>
              </div>
            </div>
            <p className={`${metaCls} mt-[var(--space-2)]`}>
              Tiền tố {issued.tokenPrefix} · phạm vi {issued.scope}
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-[var(--space-2)]">
          <h3 className="text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] font-semibold text-[var(--text-primary)]">
            Mã truy cập ({state.total})
          </h3>
          <Button
            size="sm"
            disabled={state.busyId !== null}
            onClick={() => void state.issue()}
          >
            Cấp mã mới
          </Button>
        </div>
        <p className={metaCls}>
          Mã cấp từ Cài đặt chỉ dùng để nhắn tin (messaging), không có quyền quản trị.
          {agent.status === 'suspended'
            ? ' Agent đang tạm ngưng: mã chưa xác thực được cho tới khi kích hoạt lại.'
            : ''}
        </p>

        {state.error && state.tokens.length > 0 && (
          <p role="alert" className="rounded-[var(--radius-md)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]">
            {state.error}
          </p>
        )}

        {state.loading && state.tokens.length === 0 ? (
          <PageLoading label="Đang tải mã truy cập" />
        ) : state.error && state.tokens.length === 0 ? (
          <PageError
            title="Không tải được mã truy cập"
            message={state.error}
            onRetry={() => void state.load()}
          />
        ) : state.tokens.length === 0 ? (
          <PageEmpty title="Agent này chưa có mã nào">
            <p className={metaCls}>Bấm “Cấp mã mới” để tạo mã đầu tiên.</p>
          </PageEmpty>
        ) : (
          <ul className="flex flex-col gap-[var(--space-2)]">
            {state.tokens.map((token) => (
              <li
                key={token.id}
                className="flex min-w-0 flex-wrap items-center gap-[var(--space-3)] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-3)]"
              >
                <div className="min-w-0 flex-1 basis-48">
                  <p className="break-all font-mono text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-semibold text-[var(--text-primary)]">
                    {token.tokenPrefix}…
                  </p>
                  <p className={metaCls}>
                    Tạo {formatDateTime(token.createdAt)}
                    {' · '}Dùng gần nhất {formatDateTime(token.lastUsedAt)}
                    {token.expiresAt
                      ? ` · Hết hạn ${formatDateTime(token.expiresAt)}` : ''}
                  </p>
                  {token.scope === 'admin' && token.status !== 'revoked' && (
                    <p className={metaCls}>
                      Mã admin không xoay được trong Cài đặt — hãy xoay qua
                      đường quản trị cũ (/admin). Tại đây chỉ thu hồi được.
                    </p>
                  )}
                </div>
                {token.scope === 'admin' && (
                  <Badge variant="warning">admin</Badge>
                )}
                <Badge variant={TOKEN_STATUS[token.status].variant} dot>
                  {TOKEN_STATUS[token.status].label}
                </Badge>
                {token.status !== 'revoked' && (
                  <div className="flex flex-wrap gap-[var(--space-2)]">
                    {token.status === 'active' && token.scope !== 'admin' && (
                      <Button
                        size="sm" variant="outline"
                        disabled={state.busyId !== null}
                        aria-label={`Xoay mã ${token.tokenPrefix}`}
                        onClick={() => setRotateTarget(token)}
                      >
                        Xoay mã
                      </Button>
                    )}
                    <Button
                      size="sm" variant="destructive-outline"
                      disabled={state.busyId !== null}
                      aria-label={`Thu hồi mã ${token.tokenPrefix}`}
                      onClick={() => setRevokeTarget(token)}
                    >
                      Thu hồi
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        {state.tokens.length < state.total && (
          <Button
            variant="outline"
            disabled={state.busyId !== null}
            onClick={() => void state.loadMore()}
          >
            Tải thêm mã ({state.tokens.length}/{state.total})
          </Button>
        )}
      </div>

      <ConfirmDialog
        open={rotateTarget !== null}
        title="Xoay mã này?"
        description={rotateTarget
          ? `Mã ${rotateTarget.tokenPrefix}… sẽ bị thu hồi ngay và mã mới hiện đúng một lần. Agent đang dùng mã cũ sẽ mất kết nối cho tới khi được cập nhật mã mới.`
          : ''}
        confirmLabel="Xoay mã"
        onCancel={() => setRotateTarget(null)}
        onConfirm={async () => {
          if (rotateTarget) await state.rotate(rotateTarget);
          setRotateTarget(null);
        }}
      />
      <ConfirmDialog
        open={revokeTarget !== null}
        title="Thu hồi mã này?"
        description={revokeTarget
          ? `Mã ${revokeTarget.tokenPrefix}… sẽ bị từ chối xác thực ngay và không khôi phục được. Agent đang dùng mã này sẽ mất kết nối.`
          : ''}
        confirmLabel="Thu hồi mã"
        onCancel={() => setRevokeTarget(null)}
        onConfirm={async () => {
          if (revokeTarget) await state.revoke(revokeTarget);
          setRevokeTarget(null);
        }}
      />
    </AccessibleDialog>
  );
}
