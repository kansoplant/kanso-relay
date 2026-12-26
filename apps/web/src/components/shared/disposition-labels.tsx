import type { MessageDispositionDto } from '@kanso-relay/shared';
import { Tooltip } from '@/components/ui/tooltip';
import {
  agentNameParts, memberLabels, type ThreadMemberNames,
} from '@/lib/display-name';

/**
 * Monitor-only disposition label beside the message time
 * (ADR-0031; wording Owner 2026-12-26). Short form:
 * `16:10 · Không được Tony xử lý` — the time is the bubble's
 * own, this renders only the label after it. The full plain
 * explanation lives in the shared tooltip (hover/focus/tap):
 * "Tony không xử lý tin này vì Ethan và Tony chưa được kết
 * nối quyền giao việc." Real agent names, never `@handle`
 * while a display name exists: recipient from the Monitor
 * projection (`recipientDisplayName`), then the member
 * label, `@handle` only as the last fallback. The caller
 * renders this in Monitor mode only; Messages never shows it
 * and the API omits dispositions outside Monitor.
 */
export function DispositionLabels({
  dispositions, senderName, members, align = 'start',
}: {
  dispositions?: MessageDispositionDto[];
  /** Sender label (real name) for the tooltip explanation. */
  senderName: string;
  members: ThreadMemberNames[];
  align?: 'start' | 'end';
}) {
  if (!dispositions?.length) return null;
  const labels = memberLabels(members);
  return (
    <>
      {dispositions.map((d) => {
        const recipient = agentNameParts(d.recipientDisplayName).name
          ?? labels.get(d.recipientAgentId)
          ?? `@${d.recipientHandle}`;
        const short = `Không được ${recipient} xử lý`;
        const explanation = `${recipient} không xử lý tin này vì `
          + `${senderName} và ${recipient} chưa được kết nối `
          + 'quyền giao việc.';
        return (
          <span key={`${d.messageId}:${d.recipientAgentId}`}
            data-disposition-label>
            {' · '}
            <Tooltip align={align}
              label={`${short} — xem lý do`}
              content={explanation}
              triggerText={short}
              contentClassName="max-w-[min(240px,64vw)]" />
          </span>
        );
      })}
    </>
  );
}
