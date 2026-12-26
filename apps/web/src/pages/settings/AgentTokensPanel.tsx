import { useState } from 'react';
import { AccessibleDialog } from '@/components/AccessibleDialog';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { OneTimeTokenBanner } from '@/components/OneTimeTokenBanner';
import { PageEmpty, PageError, PageLoading } from '@/components/page-state';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type {
  IdentityApi, SettingsAgent, SettingsAgentToken,
} from '@/lib/identity-api';
import { agentNameParts } from '@/lib/display-name';
import { useAgentTokens } from './use-agent-tokens';
import type { StepUpCoordinator } from './use-step-up-coordinator';
import { formatDateTime } from './visual-helpers';

export interface AgentTokensDialogProps {
  api: IdentityApi;
  agent: SettingsAgent;
  stepUp: StepUpCoordinator;
  onClose: () => void;
  /** Fired after issue/rotate/revoke so the parent card count refreshes. */
  onTokensChanged?: () => void | Promise<void>;
}

const metaCls =
  'text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]';

const TOKEN_STATUS: Record<SettingsAgentToken['status'], {
  label: string; variant: 'success' | 'destructive' | 'warning';
}> = {
  active: { label: 'Hiệu lực', variant: 'success' },
  revoked: { label: 'Đã thu hồi', variant: 'destructive' },
  expired: { label: 'Đã hết hạn', variant: 'warning' },
};

/**
 * Agent token detail: centred modal max-w672 on sm+, bottom
 * sheet sliding up on phones (Owner 2026-12-25, replacing the
 * card that expanded below the agent list; same presentation
 * as the member detail). Rotate/revoke happen here through the
 * existing per-agent token API. Token list is a divider box
 * (rows p12, Hiệu lực/Đã thu hồi badge, prefix only — the
 * plaintext is never listed, token names have no backend).
 * New-token banner is primary-container radius 8 p16 with copy.
 * Settings issues messaging tokens only; an existing admin-scope
 * token is labelled, cannot be rotated here, revoke only.
 * The file keeps its historical Panel name: snapshot pushes
 * cannot delete the old path.
 */
export function AgentTokensDialog({
  api, agent, stepUp, onClose, onTokensChanged,
}: AgentTokensDialogProps) {
  const state = useAgentTokens(api, agent.id, stepUp, onTokensChanged);
  const [rotateTarget, setRotateTarget] = useState<SettingsAgentToken | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<SettingsAgentToken | null>(null);
  const issued = state.issued;
  const { name, title } = agentNameParts(agent.displayName, agent.title);

  return (
    <AccessibleDialog
      open size="lg" structured
      title={`Chi tiết mã truy cập — ${name ?? agent.handle}`}
      description={title ? `${title} · ${agent.handle}` : agent.handle}
      onClose={onClose}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-[var(--space-4)] overflow-y-auto p-[var(--space-5)]">
        <p className={metaCls}>
          Giá trị mã không hiển thị lại sau khi tạo; danh sách chỉ hiện tiền tố mã.
          Mã cấp từ Cài đặt chỉ dùng để nhắn tin, không có quyền quản trị.
          {agent.status === 'suspended'
            ? ' Agent đang tạm ngưng: mã chưa xác thực được cho tới khi kích hoạt lại.'
            : ''}
        </p>
        {issued && (
          <OneTimeTokenBanner
            token={issued.token}
            tokenPrefix={issued.tokenPrefix}
            scope={issued.scope}
            rotatedFromTokenId={issued.rotatedTokenId}
            onDismiss={state.dismissIssued}
          />
        )}

        <h4 className="text-[length:var(--text-title-sm)] leading-[var(--leading-title-sm)] font-semibold text-[var(--text-primary)]">
          Mã truy cập ({state.total})
        </h4>

        {state.error && state.tokens.length > 0 && (
          <p role="alert" className="rounded-[var(--radius-sm)] bg-[var(--status-error-bg)] p-[var(--space-3)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--status-error)]">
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
          <ul className="divide-y divide-[var(--border-default)] overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-default)]">
            {state.tokens.map((token) => (
              <li
                key={token.id}
                className="flex min-w-0 flex-wrap items-center gap-[var(--space-3)] p-[var(--space-3)]"
              >
                <div className="min-w-0 flex-1 basis-48">
                  <p className="break-all font-mono text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] font-semibold text-[var(--text-primary)]">
                    {token.tokenPrefix}…
                  </p>
                  <p className={`${metaCls} tnum`}>
                    Tạo {formatDateTime(token.createdAt)}
                    {' · '}Dùng gần nhất {formatDateTime(token.lastUsedAt)}
                    {token.expiresAt
                      ? ` · Hết hạn ${formatDateTime(token.expiresAt)}` : ''}
                    {token.revokedAt
                      ? ` · Thu hồi ${formatDateTime(token.revokedAt)}` : ''}
                  </p>
                  {token.scope === 'admin' && token.status !== 'revoked' && (
                    <p className={metaCls}>
                      Mã admin không xoay được trong Cài đặt — hãy xoay qua
                      đường quản trị cũ (/admin). Tại đây chỉ thu hồi được.
                    </p>
                  )}
                </div>
                {token.scope === 'admin' && <Badge variant="warning">admin</Badge>}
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

      <div className="flex shrink-0 flex-wrap justify-end gap-[var(--space-2)] border-t border-[var(--border-default)] px-[var(--space-5)] py-[var(--space-4)]">
        <Button variant="outline" onClick={onClose}
          aria-label="Đóng chi tiết mã">
          Đóng
        </Button>
        <Button disabled={state.busyId !== null}
          onClick={() => void state.issue()}>
          Cấp mã mới
        </Button>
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
