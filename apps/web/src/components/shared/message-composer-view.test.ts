/**
 * Pure view-state matrix for the mobile composer pill
 * (simulated inputs only): send-button visibility across
 * draft/attachment/sending states, and the multiline threshold
 * from real textarea measurements (wrap without newline, true
 * newline, 128px cap, 200% text size).
 */
import { describe, expect, it } from 'vitest';
import {
  isMultilineMeasure, resolveMultiline, showMobileSendButton,
} from './message-composer-view';

describe('showMobileSendButton (simulated)', () => {
  it('hides when empty or whitespace-only with nothing attached', () => {
    expect(showMobileSendButton({
      draft: '', attachmentStatuses: [], sending: false,
    })).toBe(false);
    expect(showMobileSendButton({
      draft: '   \n\t ', attachmentStatuses: [], sending: false,
    })).toBe(false);
  });

  it('shows with text, even beside an uploading attachment', () => {
    expect(showMobileSendButton({
      draft: 'Chào', attachmentStatuses: [], sending: false,
    })).toBe(true);
    expect(showMobileSendButton({
      draft: 'Chào', attachmentStatuses: ['uploading'],
      sending: false,
    })).toBe(true);
  });

  it('shows for a ready attachment without text (file-only send)', () => {
    expect(showMobileSendButton({
      draft: '', attachmentStatuses: ['ready'], sending: false,
    })).toBe(true);
    expect(showMobileSendButton({
      draft: ' ', attachmentStatuses: ['error', 'ready'],
      sending: false,
    })).toBe(true);
  });

  it('hides while only uploading or only errored, no text', () => {
    expect(showMobileSendButton({
      draft: '', attachmentStatuses: ['uploading'], sending: false,
    })).toBe(false);
    expect(showMobileSendButton({
      draft: '', attachmentStatuses: ['error'], sending: false,
    })).toBe(false);
  });

  it('stays visible while sending, whatever the draft now holds', () => {
    expect(showMobileSendButton({
      draft: '', attachmentStatuses: [], sending: true,
    })).toBe(true);
  });
});

describe('isMultilineMeasure (simulated measurements)', () => {
  // One line at body-md: 22 line-height + 10+10 padding + 0
  // border (mobile pill textarea is borderless) = 42px.
  const base = {
    lineHeight: 22, paddingTop: 10, paddingBottom: 10,
    borderTop: 0, borderBottom: 0,
  };

  it('single line, including 1px sub-pixel tolerance', () => {
    expect(isMultilineMeasure({ ...base, scrollHeight: 42 }))
      .toBe(false);
    expect(isMultilineMeasure({ ...base, scrollHeight: 43 }))
      .toBe(false);
  });

  it('wrapped line without any newline is multiline', () => {
    // scrollHeight grows by a full line-height when text wraps.
    expect(isMultilineMeasure({ ...base, scrollHeight: 64 }))
      .toBe(true);
  });

  it('true newline and the 128px cap stay multiline', () => {
    expect(isMultilineMeasure({ ...base, scrollHeight: 86 }))
      .toBe(true);
    expect(isMultilineMeasure({ ...base, scrollHeight: 240 }))
      .toBe(true);
  });

  it('200% text: one tall line is not multiline', () => {
    const zoomed = {
      lineHeight: 44, paddingTop: 10, paddingBottom: 10,
      borderTop: 0, borderBottom: 0,
    };
    expect(isMultilineMeasure({ ...zoomed, scrollHeight: 64 }))
      .toBe(false);
    expect(isMultilineMeasure({ ...zoomed, scrollHeight: 108 }))
      .toBe(true);
  });

  it('min-height floor alone is not multiline (expanded form)', () => {
    // Expanded padding: one line = 22+12+4 = 38, min-height 44
    // floors scrollHeight at 44; two lines report 60.
    const expanded = {
      ...base, paddingTop: 12, paddingBottom: 4, minHeight: 44,
    };
    expect(isMultilineMeasure({ ...expanded, scrollHeight: 44 }))
      .toBe(false);
    expect(isMultilineMeasure({ ...expanded, scrollHeight: 60 }))
      .toBe(true);
  });

  it('invalid measurements read as single-line', () => {
    expect(isMultilineMeasure({ ...base, scrollHeight: Number.NaN }))
      .toBe(false);
    expect(isMultilineMeasure({
      ...base, lineHeight: 0, paddingTop: 0, paddingBottom: 0,
      scrollHeight: 42,
    })).toBe(false);
  });
});

describe('resolveMultiline expanded-form hysteresis (simulated)', () => {
  const base = {
    measuredMultiline: false, currentMultiline: true,
    widestLineWidth: 300, singleLineTextWidth: 262,
  };

  it('stays expanded when full width fits but single-line wraps', () => {
    expect(resolveMultiline(base)).toBe(true);
  });

  it('collapses once the widest line fits the single-line width', () => {
    expect(resolveMultiline({ ...base, widestLineWidth: 262 }))
      .toBe(false);
    expect(resolveMultiline({ ...base, widestLineWidth: 200 }))
      .toBe(false);
  });

  it('measured multiline always expands; single form never sticks', () => {
    expect(resolveMultiline({
      ...base, measuredMultiline: true, widestLineWidth: 10,
    })).toBe(true);
    expect(resolveMultiline({ ...base, currentMultiline: false }))
      .toBe(false);
  });

  it('invalid widths collapse instead of sticking expanded', () => {
    expect(resolveMultiline({
      ...base, widestLineWidth: Number.NaN,
    })).toBe(false);
  });
});
