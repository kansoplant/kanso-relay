/**
 * Pure view-state for the mobile composer pill (plan
 * docs/plans/mobile-composer-pill-v0.1.md, ES-22): the hook /
 * this helper think, the component only renders the booleans.
 * Keeping the decisions here makes every state unit-testable
 * without layout: empty / whitespace draft, attachment
 * uploading vs ready vs error, sending, and the multiline
 * threshold derived from real textarea measurements.
 */

export type ComposerAttachmentStatus = 'uploading' | 'ready' | 'error';

export interface MobileSendVisibilityInput {
  draft: string;
  attachmentStatuses: readonly ComposerAttachmentStatus[];
  sending: boolean;
}

/**
 * The mobile send button appears only when there is something
 * sendable: non-whitespace text, a ready attachment (file-only
 * sends stay reachable), or a send already in flight (so the
 * button does not vanish mid-send). An attachment still
 * uploading, with no text and nothing ready, shows no send
 * button yet — its chip already reports the upload.
 */
export function showMobileSendButton(
  input: MobileSendVisibilityInput,
): boolean {
  return input.sending
    || input.draft.trim().length > 0
    || input.attachmentStatuses.includes('ready');
}

export interface TextareaMeasure {
  /** Full content height (scrollHeight after height:auto). */
  scrollHeight: number;
  /** Computed line-height in px at the current text size. */
  lineHeight: number;
  paddingTop: number;
  paddingBottom: number;
  borderTop: number;
  borderBottom: number;
}

/**
 * Multiline means more than one *displayed* line: a long line
 * that wraps without any newline counts, and the threshold is
 * derived from the measured one-line height (line-height +
 * vertical padding + border) at the current font size, never a
 * hard-coded px value, so 200% text zoom stays correct. A 1px
 * tolerance absorbs sub-pixel rounding. Invalid measurements
 * (jsdom, unlaid-out element) read as single-line.
 */
export function isMultilineMeasure(measure: TextareaMeasure): boolean {
  const oneLine = measure.lineHeight + measure.paddingTop
    + measure.paddingBottom + measure.borderTop
    + measure.borderBottom;
  if (!Number.isFinite(oneLine) || oneLine <= 0
    || !Number.isFinite(measure.scrollHeight)) {
    return false;
  }
  return measure.scrollHeight > oneLine + 1;
}
