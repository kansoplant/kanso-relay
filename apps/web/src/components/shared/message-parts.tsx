/**
 * Timeline message content: text, attachments and decision
 * cards. Extracted from conversation-workspace.tsx (at its
 * ES-21 ceiling) so Messenger and Monitor share one renderer.
 * A valid decision card replaces the canonical fallback text
 * in the same message (never both, never raw JSON); an
 * unsupported/malformed card keeps the fallback text; unknown
 * data parts render a plain notice instead of JSON. Ordinary
 * free-text messages render exactly as before and never close
 * a card.
 */
import {
  messageDecisionView, type CancelDecisionFn,
  type DecisionMessageDto, type ResolveDecisionFn,
} from '@/lib/decision-api';
import { AttachmentCard } from './attachment-card';
import { DecisionCard, DecisionResponseNotice } from './decision-card';
import { useDecisionCard } from './use-decision-card';

/**
 * Timeline chrome for a message (chốt 30/12/2026): a valid
 * decision request/response stands plain on desktop; anything
 * else — ordinary text, attachments, a malformed/unsupported
 * card keeping its fallback text — keeps the bubble.
 */
export function decisionChromeForMessage(
  message: DecisionMessageDto,
): 'plain-desktop' | 'bubble' {
  const view = messageDecisionView(message);
  return view.request || view.response ? 'plain-desktop' : 'bubble';
}

export interface MessagePartsProps {
  threadId: string;
  message: DecisionMessageDto;
  onDownload: (assetId: string) => Promise<Blob>;
  resolveDecision?: ResolveDecisionFn;
  cancelDecision?: CancelDecisionFn;
  onDecisionChanged?: () => void;
  onAccessLost?: (err: unknown) => void;
}

function DecisionCardContainer(props: MessagePartsProps & {
  view: ReturnType<typeof messageDecisionView>;
}) {
  const request = props.view.request!;
  const card = useDecisionCard({
    threadId: props.threadId,
    request,
    state: props.view.state,
    resolve: props.resolveDecision,
    cancel: props.cancelDecision,
    onChanged: props.onDecisionChanged,
    onAccessLost: props.onAccessLost,
  });
  return (
    <DecisionCard view={card.view} onChoose={card.choose}
      onRetry={card.retry} onCancel={card.cancel} />
  );
}

export function MessageParts(props: MessagePartsProps) {
  const { message } = props;
  if (message.contentError) {
    return <span>Nội dung tin nhắn không khả dụng.</span>;
  }
  const view = messageDecisionView(message);
  const hasText = message.parts.some((part) => part.type === 'text');
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {message.parts.map((part, index) => {
        if (part.type === 'text') {
          return view.suppressText ? null : (
            <p key={index}>{part.text}</p>
          );
        }
        if (part.type === 'data') {
          if (view.request
            && (part.data as { kind?: unknown } | null)?.kind
              === 'decision_request') {
            return (
              <DecisionCardContainer key={index} {...props}
                view={view} />
            );
          }
          if (view.response
            && (part.data as { kind?: unknown } | null)?.kind
              === 'decision_response') {
            return (
              <DecisionResponseNotice key={index}
                optionId={view.response.optionId}
                optionLabel={message.parts.find(
                  (p) => p.type === 'text')?.text}
                resolvedByLabel={view.response.resolvedByLabel}
                resolvedAt={view.response.resolvedAt} />
            );
          }
          // Unsupported/malformed/unknown structured data: the
          // fallback text (when present) is the readable form.
          return hasText ? null : (
            <p key={index}
              className="text-[var(--text-secondary)]">
              Nội dung có cấu trúc không hiển thị trực tiếp được.
            </p>
          );
        }
        return (
          <AttachmentCard
            key={`${props.threadId}:${message.id}:${index}`}
            part={part} onDownload={props.onDownload} />
        );
      })}
    </div>
  );
}
