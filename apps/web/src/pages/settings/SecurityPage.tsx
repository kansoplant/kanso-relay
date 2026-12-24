import { useEffect, useMemo, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PageError, PageLoading } from '@/components/page-state';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Select } from '@/components/ui/select';
import { useApiOptional } from '@/lib/auth';
import {
  createIdentityApi, type IdentityApi, type SettingsAllowlistEntry,
} from '@/lib/identity-api';
import { AllowlistEntries, PairCheckNotice } from './AllowlistEntries';
import { SecurityStatusCards } from './SecurityStatusCards';
import { StepUpDialog } from './StepUpDialog';
import { useSecurity } from './use-security';

export interface SecurityPageProps {
  api?: IdentityApi;
}

const cardCls =
  'rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)] shadow-[var(--shadow-xs)]';
const bodyCls =
  'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]';
const titleCls =
  'text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] font-semibold text-[var(--text-primary)]';

/**
 * Settings > Bảo mật hệ thống (S3a/S3b, Owner-only): directional
 * allowlist (default-open), chốt session policy and read-only
 * kv_ fallback status. No fallback toggle/countdown exists in
 * this slice — changes go through the runbook + deploy approval.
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
  const [senderId, setSenderId] = useState('');
  const [recipientId, setRecipientId] = useState('');
  const [confirmAdd, setConfirmAdd] = useState(false);
  const [removeTarget, setRemoveTarget] =
    useState<SettingsAllowlistEntry | null>(null);
  const hasData = state.status !== null;
  // Exact counts come from the backend aggregate, not the
  // loaded page: absent = zero rows (default-open), even when
  // other senders fill every loaded page.
  const senderCount = senderId
    ? state.senderCounts.find((c) => c.senderAgentId === senderId)
      ?.senderEntryCount ?? 0
    : null;
  const sender = state.agents.find((a) => a.id === senderId);
  const recipient = state.agents.find((a) => a.id === recipientId);
  const pairKey = senderId && recipientId
    ? `${senderId}:${recipientId}` : null;
  const { checkPair } = state;
  useEffect(() => {
    if (pairKey && senderId !== recipientId) {
      void checkPair(senderId, recipientId);
    }
    // Re-check when the list changes (add/remove) too.
  }, [checkPair, pairKey, recipientId, senderId, state.total]);
  const pair = state.pairCheck?.key === pairKey
    ? state.pairCheck : null;
  const duplicate = pair?.status === 'duplicate' ||
    state.entries.some((e) =>
      e.senderAgentId === senderId &&
      e.recipientAgentId === recipientId);
  const canAdd = Boolean(senderId && recipientId &&
    senderId !== recipientId && !duplicate && !state.busy &&
    pair?.status === 'clear');

  const submitAdd = async () => {
    if (await state.add(senderId, recipientId)) {
      setRecipientId('');
    }
    setConfirmAdd(false);
  };

  return (
    <section className="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-[var(--space-5)]">
      <header>
        <h2 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">
          Bảo mật hệ thống
        </h2>
        <p className={`mt-[var(--space-1)] ${bodyCls}`}>
          Danh sách cho phép nhắn tin, chính sách phiên và trạng thái mã
          dự phòng. Chỉ Chủ sở hữu mới thấy và dùng được mục này.
        </p>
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
        <PageLoading label="Đang tải Bảo mật hệ thống" />
      ) : state.error && !hasData ? (
        <PageError
          title="Không tải được Bảo mật hệ thống"
          message={state.error}
          onRetry={() => void state.load()}
        />
      ) : state.status && (
        <>
          <SecurityStatusCards status={state.status} />

          <div>
            <h3 className={titleCls}>
              Danh sách cho phép nhắn tin ({state.total})
            </h3>
            <p className={`mt-[var(--space-1)] ${bodyCls}`}>
              Agent chưa có dòng nào thì nhắn được mọi agent đang hoạt
              động (mặc định mở). Thêm dòng đầu tiên sẽ đóng danh sách:
              từ đó agent chỉ nhắn được những agent có trong danh sách.
              Xoá dòng cuối sẽ mở rộng lại thành nhắn được mọi agent,
              không phải thu hẹp.
            </p>

            <form
              className={`${cardCls} mt-[var(--space-3)] flex flex-col gap-[var(--space-3)]`}
              onSubmit={(event) => {
                event.preventDefault();
                if (!canAdd) return;
                if (senderCount === 0) setConfirmAdd(true);
                else void submitAdd();
              }}
            >
              <div className="grid gap-[var(--space-3)] sm:grid-cols-2">
                <FormField label="Agent gửi" required>
                  {(field) => (
                    <Select
                      {...field}
                      value={senderId}
                      placeholder="Chọn agent gửi"
                      onChange={(e) => setSenderId(e.target.value)}
                    >
                      {state.agents.map((agent) => (
                        <option key={agent.id} value={agent.id}>
                          {agent.handle}
                          {agent.status === 'suspended'
                            ? ' (đã tạm ngưng)' : ''}
                        </option>
                      ))}
                    </Select>
                  )}
                </FormField>
                <FormField label="Agent nhận" required>
                  {(field) => (
                    <Select
                      {...field}
                      value={recipientId}
                      placeholder="Chọn agent nhận"
                      onChange={(e) => setRecipientId(e.target.value)}
                    >
                      {state.agents
                        .filter((agent) => agent.id !== senderId)
                        .map((agent) => (
                          <option key={agent.id} value={agent.id}>
                            {agent.handle}
                            {agent.status === 'suspended'
                              ? ' (đã tạm ngưng)' : ''}
                          </option>
                        ))}
                    </Select>
                  )}
                </FormField>
              </div>
              {sender && senderCount === 0 && (
                <p role="alert" className={bodyCls}>
                  {sender.handle} chưa có dòng nào và đang nhắn được mọi
                  agent. Thêm dòng đầu tiên sẽ đóng danh sách của agent này.
                </p>
              )}
              {duplicate && (
                <p role="alert" className={bodyCls}>
                  Cặp agent này đã có trong danh sách cho phép.
                </p>
              )}
              {pairKey && !duplicate && pair?.status !== 'clear' && (
                <PairCheckNotice
                  status={pair?.status === 'error' ? 'error' : 'checking'}
                  onRetry={() => void checkPair(senderId, recipientId)}
                />
              )}
              <div>
                <Button type="submit" disabled={!canAdd}>
                  Thêm vào danh sách
                </Button>
              </div>
            </form>

            <AllowlistEntries
              entries={state.entries}
              total={state.total}
              busy={state.busy}
              onRemove={setRemoveTarget}
              onLoadMore={() => void state.loadMore()}
            />
          </div>
        </>
      )}

      <ConfirmDialog
        open={confirmAdd}
        title="Đóng danh sách của agent gửi?"
        description={sender && recipient
          ? `${sender.handle} đang nhắn được mọi agent (mặc định mở). Thêm ${recipient.handle} làm dòng đầu tiên sẽ đóng danh sách: từ đó ${sender.handle} chỉ nhắn được agent có trong danh sách.`
          : ''}
        confirmLabel="Thêm và đóng danh sách"
        onCancel={() => setConfirmAdd(false)}
        onConfirm={submitAdd}
      />
      <ConfirmDialog
        open={removeTarget !== null}
        title="Xoá dòng cho phép này?"
        description={removeTarget
          ? removeTarget.isLastForSender
            ? `Đây là dòng cuối của ${removeTarget.senderHandle}. Xoá xong, ${removeTarget.senderHandle} sẽ nhắn được mọi agent đang hoạt động trở lại — quyền rộng hơn, không hẹp hơn.`
            : `${removeTarget.senderHandle} sẽ không còn nhắn được ${removeTarget.recipientHandle}. Các dòng còn lại của ${removeTarget.senderHandle} vẫn giữ nguyên.`
          : ''}
        confirmLabel="Xoá dòng"
        onCancel={() => setRemoveTarget(null)}
        onConfirm={async () => {
          if (removeTarget) await state.remove(removeTarget);
          setRemoveTarget(null);
        }}
      />
      <StepUpDialog
        open={state.stepUp.open}
        onClose={state.stepUp.cancel}
        onSubmit={state.stepUp.submit}
      />
    </section>
  );
}
