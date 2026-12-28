/**
 * Shared decision card (Messenger + Monitor, one component —
 * spec M9 §4.8). Display only (ES-22): it receives the view
 * model + handlers from use-decision-card.
 * Compact native style (Owner chốt 2026-12-28): only the
 * question and the choices — no status badge, deadline,
 * decider list or separate result line. The chosen option is
 * emphasised with a solid border and a filled check; the rest
 * fade behind a dashed border. Expired / cancelled / error /
 * unauthorized keep one short line so the state stays legible.
 * KANSO tokens only, no emoji, option targets ≥44px, long text
 * wraps inside the card and many options stack vertically.
 * Monitor gets no composer from this card: the option buttons
 * are the single narrow write exception, gated server-side by
 * `can_resolve`.
 */
import { useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import type { DecisionCardView } from './use-decision-card';

function CheckCircleIcon() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" fill="currentColor"
      className="size-5 shrink-0">
      <path fillRule="evenodd" clipRule="evenodd"
        d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm-1.2 14.6-4-4 1.7-1.7 2.3 2.3 5.7-5.7 1.7 1.7-7.4 7.4Z" />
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
  const cardRef = useRef<HTMLElement>(null);
  const prevPhaseRef = useRef(phase);
  // After a write settles, the clicked button disables and
  // focus would fall to <body>: move it to the card so
  // keyboard/screen-reader users land on the outcome. Initial
  // mount (already-resolved history) never steals focus.
  useEffect(() => {
    const prev = prevPhaseRef.current;
    prevPhaseRef.current = phase;
    if (prev === 'sending' && phase !== 'sending') {
      cardRef.current?.focus();
    }
  }, [phase]);

  const selected = request.options.find(
    (option) => option.id === view.selectedOptionId);
  // Screen-reader outcome only; visually the emphasised option
  // (or the short expired/cancelled line) carries the state.
  const outcome = phase === 'resolved'
    ? `Đã chọn: ${selected?.label ?? view.selectedOptionId ?? '—'}`
    : phase === 'expired'
      ? 'Thẻ đã hết hạn, không chọn được nữa.'
      : phase === 'cancelled'
        ? 'Thẻ đã bị hủy, không chọn được nữa.'
        : null;

  return (
    <section ref={cardRef} tabIndex={-1}
      aria-label={`Thẻ quyết định: ${request.question}`}
      aria-busy={phase === 'sending'}
      data-decision-card={request.decisionId}
      data-decision-phase={phase}
      className="w-full min-w-0 max-w-[560px] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
      <h3 className="text-[length:var(--text-body-md)] leading-[var(--leading-body-md)] text-[var(--text-primary)] [overflow-wrap:anywhere]">
        {request.question}
      </h3>
      {request.context ? (
        <p className="mt-1 text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] whitespace-pre-wrap text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          {request.context}
        </p>
      ) : null}
      {outcome ? (
        <p role="status" className="sr-only">{outcome}</p>
      ) : null}

      <div className="mt-2.5 flex flex-col gap-2" role="group"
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
                'coarse-touch-target flex min-h-11 w-full min-w-0 items-center gap-2 rounded-[var(--radius-md)] border px-3.5 py-2.5 text-left [transition:var(--transition-interactive)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]',
                isSelected
                  ? 'border-solid border-[var(--text-primary)] bg-[var(--bg-surface)] text-[var(--text-primary)]'
                  : disabled
                    ? 'border-dashed border-[var(--border-default)] bg-transparent text-[var(--state-disabled-text)]'
                    : 'border-dashed border-[var(--border-strong)] bg-transparent text-[var(--text-primary)]',
                !disabled
                  && 'hover:border-solid hover:border-[var(--text-secondary)] hover:bg-[var(--bg-hover)] active:bg-[var(--state-active-bg)]',
              )}>
              <span className="min-w-0 flex-1">
                <span className={cn(
                  'block text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] [overflow-wrap:anywhere]',
                  isSelected ? 'font-semibold' : 'font-medium',
                )}>
                  {option.label}
                </span>
                {option.description ? (
                  <span className="mt-0.5 block text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                    {option.description}
                  </span>
                ) : null}
              </span>
              {isSelected ? (
                <span className="text-[var(--text-primary)]">
                  <CheckCircleIcon />
                </span>
              ) : isSending ? (
                <span aria-hidden
                  className="size-5 shrink-0 animate-spin rounded-full border-2 border-[var(--border-strong)] border-t-[var(--action-primary)]" />
              ) : null}
            </button>
          );
        })}
      </div>

      {phase === 'expired' || phase === 'cancelled' ? (
        <p className="mt-2 text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">
          {phase === 'expired' ? 'Đã hết hạn' : 'Đã hủy'}
        </p>
      ) : null}
      {phase === 'sending' && view.cancelling ? (
        <p role="status" className="mt-2 text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
          Đang hủy thẻ…
        </p>
      ) : null}
      {view.unauthorizedReason ? (
        <p className="mt-2 flex items-start gap-2 text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
          <LockIcon />
          <span>{view.unauthorizedReason}</span>
        </p>
      ) : null}
      {phase === 'error' && view.errorMessage ? (
        <div role="alert" className="mt-2">
          <p className="text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--status-error)]">
            {view.errorMessage}
          </p>
          {view.retryable ? (
            <button type="button" onClick={onRetry}
              className="coarse-touch-target mt-1 inline-flex min-h-11 items-center rounded-[var(--radius-md)] border border-dashed border-[var(--border-strong)] px-4 py-2 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)] [transition:var(--transition-interactive)] hover:border-solid hover:bg-[var(--bg-hover)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
              Thử lại
            </button>
          ) : null}
        </div>
      ) : null}
      {view.canCancel ? (
        <button type="button" onClick={onCancel}
          className="coarse-touch-target mt-1 inline-flex min-h-11 items-center px-1 py-2 text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-secondary)] [transition:var(--transition-interactive)] hover:text-[var(--status-error)] focus-visible:outline-none focus-visible:shadow-[var(--focus-ring)]">
          Hủy thẻ quyết định
        </button>
      ) : null}
    </section>
  );
}

/**
 * Compact notice for a decision_response message (no raw JSON).
 * Visually one short line with the human-readable option label
 * (from the canonical fallback text) — never the raw option
 * code, which may be an opaque id. Screen readers get the full
 * outcome context via aria-label; the visible line stays terse.
 */
export function DecisionResponseNotice({
  optionId, optionLabel, resolvedByLabel,
}: {
  optionId: string;
  optionLabel?: string;
  resolvedByLabel?: string;
  resolvedAt?: string;
}) {
  const label = optionLabel
    ?.replace(/^(?:Selected|Đã chọn):?\s*/i, '').trim()
    || undefined;
  const shown = label ?? optionId;
  const srContext = label
    ? `Đã chọn: ${label}`
      + (resolvedByLabel ? `, người chọn: ${resolvedByLabel}` : '')
    : `Đã chọn phương án có mã ${optionId}`
      + (resolvedByLabel ? `, người chọn: ${resolvedByLabel}` : '');
  return (
    <p role="status" data-decision-response aria-label={srContext}
      className="flex min-w-0 items-center gap-2 text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-primary)] [overflow-wrap:anywhere]">
      <CheckCircleIcon />
      <span aria-hidden className="font-medium">{shown}</span>
    </p>
  );
}
