/**
 * Shared decision card (Messenger + Monitor, one component —
 * spec M9 §4.8). Display only (ES-22): it receives the view
 * model + handlers from use-decision-card and renders pending /
 * sending / resolved / expired / cancelled / error states.
 * KANSO tokens only, no emoji, option targets ≥44px, long text
 * wraps inside the card and many options stack vertically.
 * Monitor gets no composer from this card: the option buttons
 * are the single narrow write exception, gated server-side by
 * `can_resolve`.
 */
import { useEffect, useRef } from 'react';
import { Badge } from '@/components/ui/badge';
import { formatDateTimeShort } from '@/lib/format';
import { cn } from '@/lib/utils';
import type { DecisionCardView, DecisionPhase } from './use-decision-card';

const STATUS: Record<DecisionPhase, {
  label: string;
  variant: 'neutral' | 'success' | 'warning' | 'destructive' | 'primary';
}> = {
  pending: { label: 'Đang chờ quyết định', variant: 'primary' },
  sending: { label: 'Đang gửi…', variant: 'primary' },
  resolved: { label: 'Đã chốt', variant: 'success' },
  expired: { label: 'Đã hết hạn', variant: 'warning' },
  cancelled: { label: 'Đã hủy', variant: 'neutral' },
  error: { label: 'Chưa gửi được', variant: 'destructive' },
};

function CheckIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round"
      strokeLinejoin="round" className="size-5 shrink-0">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.75" strokeLinecap="round"
      strokeLinejoin="round" className="mt-0.5 size-4 shrink-0">
      <rect x="3" y="11" width="18" height="11" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  );
}

export function DecisionCard({ view, onChoose, onRetry, onCancel }: {
  view: DecisionCardView;
  onChoose: (optionId: string) => void;
  onRetry: () => void;
  onCancel: () => void;
}) {
  const { request, phase } = view;
  const status = STATUS[phase];
  const statusRef = useRef<HTMLParagraphElement>(null);
  const prevPhaseRef = useRef(phase);
  // After a write settles, the clicked button disables and
  // focus would fall to <body>: move it to the status line so
  // keyboard/screen-reader users land on the outcome. Initial
  // mount (already-resolved history) never steals focus.
  useEffect(() => {
    const prev = prevPhaseRef.current;
    prevPhaseRef.current = phase;
    if (prev === 'sending' && phase !== 'sending') {
      statusRef.current?.focus();
    }
  }, [phase]);

  const selected = request.options.find(
    (option) => option.id === view.selectedOptionId);
  const deciderNames = request.deciders
    .map((d) => d.displayName ?? d.id).join(', ');
  const summary = phase === 'resolved'
    ? `Đã chọn: ${selected?.label ?? view.selectedOptionId ?? '—'}`
      + (view.resolvedByLabel ? ` · ${view.resolvedByLabel}` : '')
      + (view.resolvedAt
        ? ` · ${formatDateTimeShort(view.resolvedAt)}` : '')
    : phase === 'expired'
      ? 'Thẻ đã hết hạn, không chọn được nữa.'
      : phase === 'cancelled'
        ? 'Thẻ đã bị hủy, không chọn được nữa.'
        : null;

  return (
    <section aria-label={`Thẻ quyết định: ${request.question}`}
      aria-busy={phase === 'sending'}
      data-decision-card={request.decisionId}
      data-decision-phase={phase}
      className="w-full min-w-0 max-w-[560px] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 shadow-[var(--shadow-xs)] md:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-semibold tracking-[var(--tracking-wide)] text-[var(--text-secondary)] uppercase">
          Quyết định
        </span>
        <Badge variant={status.variant} dot>{status.label}</Badge>
      </div>
      <h3 className="mt-2 text-[length:var(--text-title-sm)] leading-[var(--leading-title-sm)] font-semibold text-[var(--text-primary)] [overflow-wrap:anywhere]">
        {request.question}
      </h3>
      {request.context ? (
        <p className="mt-1 text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] whitespace-pre-wrap text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          {request.context}
        </p>
      ) : null}
      <p className="mt-2 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
        Hạn trả lời: {formatDateTimeShort(view.expiresAt)}
        {deciderNames ? ` · Người quyết định: ${deciderNames}` : ''}
      </p>

      <div className="mt-3 flex flex-col gap-2" role="group"
        aria-label="Các phương án">
        {request.options.map((option) => {
          const isSelected = phase === 'resolved'
            && option.id === view.selectedOptionId;
          const isSending = phase === 'sending'
            && !view.cancelling
            && option.id === view.pendingOptionId;
          const disabled = !view.canResolve;
          return (
            <button key={option.id} type="button"
              disabled={disabled}
              aria-current={isSelected || undefined}
              aria-label={isSelected
                ? `${option.label} (đã chọn)` : option.label}
              onClick={() => onChoose(option.id)}
              className={cn(
                'coarse-touch-target flex min-h-11 w-full min-w-0 items-start gap-2 rounded-[var(--radius-sm)] border px-3 py-2 text-left [transition:var(--transition-interactive)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
                isSelected
                  ? 'border-[var(--action-primary)] bg-[var(--bg-selected)] text-[var(--text-primary)]'
                  : view.canResolve
                    ? 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)]'
                    : 'border-[var(--border-default)] bg-[var(--bg-subtle)] text-[var(--text-primary)]',
                !disabled
                  && 'hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] active:bg-[var(--state-active-bg)]',
                disabled && !isSelected
                  && 'bg-[var(--state-disabled-bg)] text-[var(--state-disabled-text)]',
              )}>
              <span className="min-w-0 flex-1">
                <span className="block text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] font-medium [overflow-wrap:anywhere]">
                  {option.label}
                </span>
                {option.description ? (
                  <span className="mt-0.5 block text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                    {option.description}
                  </span>
                ) : null}
                {isSending ? (
                  <span className="mt-0.5 block text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-medium text-[var(--text-secondary)]">
                    Đang gửi lựa chọn…
                  </span>
                ) : null}
              </span>
              {isSelected ? (
                <span className="flex shrink-0 items-center gap-1 text-[var(--status-success)]">
                  <CheckIcon />
                  <span className="text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-semibold">
                    Đã chọn
                  </span>
                </span>
              ) : isSending ? (
                <span aria-hidden
                  className="mt-0.5 size-5 shrink-0 animate-spin rounded-full border-2 border-[var(--border-strong)] border-t-[var(--action-primary)]" />
              ) : null}
            </button>
          );
        })}
      </div>

      {summary ? (
        <p ref={statusRef} tabIndex={-1} role="status"
          className="mt-3 rounded-[var(--radius-sm)] bg-[var(--bg-subtle)] px-3 py-2 text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] font-medium text-[var(--text-primary)] [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
          {summary}
        </p>
      ) : null}
      {phase === 'sending' && view.cancelling ? (
        <p role="status" className="mt-3 text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
          Đang hủy thẻ quyết định…
        </p>
      ) : null}
      {view.unauthorizedReason ? (
        <p className="mt-3 flex items-start gap-2 text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
          <LockIcon />
          <span>{view.unauthorizedReason}</span>
        </p>
      ) : null}
      {phase === 'error' && view.errorMessage ? (
        <div role="alert"
          className="mt-3 rounded-[var(--radius-sm)] border border-[var(--status-error)] bg-[var(--status-error-bg)] px-3 py-2">
          <p ref={statusRef} tabIndex={-1}
            className="text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--status-error)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
            {view.errorMessage}
          </p>
          {view.retryable ? (
            <button type="button" onClick={onRetry}
              className="coarse-touch-target mt-2 inline-flex min-h-11 items-center rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)] [transition:var(--transition-interactive)] hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
              Thử lại
            </button>
          ) : null}
        </div>
      ) : null}
      {view.canCancel ? (
        <button type="button" onClick={onCancel}
          className="coarse-touch-target mt-3 inline-flex min-h-11 items-center rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--status-error)] [transition:var(--transition-interactive)] hover:bg-[var(--status-error-bg)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
          Hủy thẻ quyết định
        </button>
      ) : null}
    </section>
  );
}

/** Compact notice for a decision_response message (no raw JSON). */
export function DecisionResponseNotice({ optionId, resolvedByLabel, resolvedAt }: {
  optionId: string;
  resolvedByLabel?: string;
  resolvedAt?: string;
}) {
  return (
    <p role="status" data-decision-response
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-[var(--radius-sm)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-primary)] [overflow-wrap:anywhere]">
      <span className="text-[var(--status-success)]"><CheckIcon /></span>
      <span>
        <strong className="font-semibold">Quyết định đã ghi nhận:</strong>
        {' '}{optionId}
        {resolvedByLabel ? ` · ${resolvedByLabel}` : ''}
        {resolvedAt ? ` · ${formatDateTimeShort(resolvedAt)}` : ''}
      </span>
    </p>
  );
}
