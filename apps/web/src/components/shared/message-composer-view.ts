/**
 * Pure view-state for the composer pill (mobile plan
 * docs/plans/mobile-composer-pill-v0.1.md; desktop pill chốt
 * 30/12/2026, ES-22): the hook /
 * this helper think, the component only renders the booleans.
 * Keeping the decisions here makes every state unit-testable
 * without layout: empty / whitespace draft, attachment
 * uploading vs ready vs error, sending, and the multiline
 * threshold derived from real textarea measurements.
 */

export type ComposerAttachmentStatus = 'uploading' | 'ready' | 'error';

export interface SendVisibilityInput {
  draft: string;
  attachmentStatuses: readonly ComposerAttachmentStatus[];
  sending: boolean;
}

/**
 * The send button (every width) appears only when there is
 * sendable: non-whitespace text, a ready attachment (file-only
 * sends stay reachable), or a send already in flight (so the
 * button does not vanish mid-send). An attachment still
 * uploading, with no text and nothing ready, shows no send
 * button yet — its chip already reports the upload.
 */
export function showSendButton(
  input: SendVisibilityInput,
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
  /** Computed min-height; scrollHeight never reports below it. */
  minHeight?: number;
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
  const threshold = Math.max(oneLine, measure.minHeight ?? 0);
  return measure.scrollHeight > threshold + 1;
}

export interface MultilineResolveInput {
  /** More than one displayed line at the current width. */
  measuredMultiline: boolean;
  /** Layout currently in the expanded (multiline) form. */
  currentMultiline: boolean;
  /** Widest draft line, measured in the textarea font. */
  widestLineWidth: number;
  /** Text width available in the single-line pill form. */
  singleLineTextWidth: number;
}

/**
 * Expanded-form hysteresis (Owner chốt 28/12/2026, Muse
 * reference): once multiline, the textarea spans the full
 * pill width and the buttons drop to their own row below, so
 * a borderline draft can measure one line at full width yet
 * still wrap in the narrower single-line form. Stay expanded
 * until the widest line fits the single-line width, or the
 * layout would flip back and forth on every keystroke.
 */
export function resolveMultiline(
  input: MultilineResolveInput,
): boolean {
  if (input.measuredMultiline) return true;
  if (!input.currentMultiline) return false;
  return Number.isFinite(input.widestLineWidth)
    && Number.isFinite(input.singleLineTextWidth)
    && input.widestLineWidth > input.singleLineTextWidth + 1;
}

let measureContext: CanvasRenderingContext2D | null | undefined;

function widestLineWidth(
  el: HTMLTextAreaElement, style: CSSStyleDeclaration,
): number {
  if (measureContext === undefined) {
    try {
      measureContext = document.createElement('canvas')
        .getContext('2d');
    } catch {
      measureContext = null;
    }
  }
  if (!measureContext) return Number.NaN;
  measureContext.font = `${style.fontStyle} ${style.fontWeight} `
    + `${style.fontSize} ${style.fontFamily}`;
  const spacing = Number.parseFloat(style.letterSpacing) || 0;
  return Math.max(0, ...el.value.split('\n').map(
    (line) => measureContext!.measureText(line).width
      + spacing * line.length,
  ));
}

/**
 * Auto-grow the textarea to 128px (then it scrolls inside)
 * and resolve the multiline boolean from the same layout
 * pass. Re-run when the send button appears/disappears (the
 * single-line text width narrows) and when the expanded form
 * toggles (hysteresis above). Single-line chrome is
 * 44px attach + 44px send when visible + 4px text padding
 * per side; the form padding comes from computed style.
 */
export function layoutComposerTextarea(
  el: HTMLTextAreaElement,
  opts: { currentMultiline: boolean; sendVisible: boolean },
): boolean {
  el.style.height = 'auto';
  const scrollHeight = el.scrollHeight;
  el.style.height = `${Math.min(scrollHeight, 128)}px`;
  const style = window.getComputedStyle(el);
  const px = (value: string) => Number.parseFloat(value) || 0;
  const measuredMultiline = isMultilineMeasure({
    scrollHeight,
    lineHeight: px(style.lineHeight),
    paddingTop: px(style.paddingTop),
    paddingBottom: px(style.paddingBottom),
    borderTop: px(style.borderTopWidth),
    borderBottom: px(style.borderBottomWidth),
    minHeight: px(style.minHeight),
  });
  if (measuredMultiline || !opts.currentMultiline) {
    return measuredMultiline;
  }
  const form = el.closest('form');
  if (!form) return measuredMultiline;
  const formStyle = window.getComputedStyle(form);
  const singleLineTextWidth = form.clientWidth
    - px(formStyle.paddingLeft) - px(formStyle.paddingRight)
    - 44 - (opts.sendVisible ? 44 : 0) - 8;
  return resolveMultiline({
    measuredMultiline,
    currentMultiline: opts.currentMultiline,
    widestLineWidth: widestLineWidth(el, style),
    singleLineTextWidth,
  });
}
