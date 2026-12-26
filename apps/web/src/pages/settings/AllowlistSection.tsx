import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Select } from '@/components/ui/select';
import { Tooltip } from '@/components/ui/tooltip';
import type { SettingsAllowlistEntry } from '@/lib/identity-api';
import { AllowlistEntries, PairCheckNotice } from './AllowlistEntries';
import type { useSecurity } from './use-security';

const cardCls =
  'rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)] lg:p-[var(--space-6)]';
const bodyCls =
  'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]';
const titleCls =
  'text-[length:var(--text-title-sm)] leading-[var(--leading-title-sm)] font-semibold text-[var(--text-primary)]';
/**
 * Agent allowlist section (visual S3, plan mục 3): compact
 * title with the default-open explanation in an info tooltip
 * (Owner 2026-12-26, not a standing paragraph), compact add
 * form (two selects, exact pair check before enabling) plus
 * the divider-box entry list. The backend is a directional
 * sender → recipient list with default-open semantics — only
 * the export layout is borrowed, never the email/domain
 * model the export draws. The consequence warnings that need
 * action (first row closes, duplicate pair) stay visible in
 * the form and confirm dialogs, never tooltip-only.
 */
export function AllowlistSection({
  state,
}: {
  state: ReturnType<typeof useSecurity>;
}) {
  const [senderId, setSenderId] = useState('');
  const [recipientId, setRecipientId] = useState('');
  const [confirmAdd, setConfirmAdd] = useState(false);
  const [removeTarget, setRemoveTarget] =
    useState<SettingsAllowlistEntry | null>(null);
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
    <div>
      <div className="flex items-center gap-[var(--space-1)]">
        <h3 className={titleCls}>
          Danh sách cho phép nhắn tin ({state.total})
        </h3>
        <Tooltip
          align="end"
          label="Giải thích danh sách cho phép nhắn tin"
          triggerText="i"
          triggerClassName="size-9 min-h-9 min-w-9 rounded-[var(--radius-circle)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-0 font-semibold text-[var(--text-secondary)] no-underline hover:bg-[var(--bg-hover)] md:min-h-9 md:min-w-9 md:px-0"
          content={(
            'Agent chưa có dòng nào thì nhắn được mọi agent đang ' +
            'hoạt động (mặc định mở). Thêm dòng đầu tiên sẽ đóng ' +
            'danh sách: từ đó agent chỉ nhắn được những agent có ' +
            'trong danh sách. Xoá dòng cuối sẽ mở rộng lại thành ' +
            'nhắn được mọi agent, không phải thu hẹp.'
          )}
        />
      </div>

      <form
        className={`${cardCls} mt-[var(--space-3)] flex flex-col gap-[var(--space-3)]`}
        onSubmit={(event) => {
          event.preventDefault();
          if (!canAdd) return;
          if (senderCount === 0) setConfirmAdd(true);
          else void submitAdd();
        }}
      >
        <div className="grid gap-[var(--space-3)] lg:grid-cols-2">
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
        {/* Full-width action on mobile; right-aligned at the
            desktop two-column form width (lg, like the grid). */}
        <div className="flex lg:justify-end">
          <Button
            type="submit" disabled={!canAdd}
            className="w-full lg:w-auto"
          >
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
    </div>
  );
}
