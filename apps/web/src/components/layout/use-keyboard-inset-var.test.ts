/**
 * Keyboard-covered strip arithmetic (simulated viewport
 * numbers): visual viewport shrunk by the keyboard, offset
 * visual viewport, layout-resize browsers, and invalid input.
 */
import { describe, expect, it } from 'vitest';
import { keyboardInset } from './use-keyboard-inset-var';

describe('keyboardInset (simulated)', () => {
  it('keyboard open: covered strip below the visual viewport', () => {
    expect(keyboardInset(740, 440, 0)).toBe(300);
  });

  it('visual viewport scrolled down still measures the strip', () => {
    expect(keyboardInset(740, 440, 120)).toBe(180);
  });

  it('keyboard closed or layout resized: no inset', () => {
    expect(keyboardInset(740, 740, 0)).toBe(0);
    expect(keyboardInset(440, 440, 0)).toBe(0);
  });

  it('pinch zoom is not a keyboard: no inset at scale ≠ 1', () => {
    // Zoomed 2x with no keyboard: visual height halves.
    expect(keyboardInset(740, 370, 0, 2)).toBe(0);
    // Zoomed and panned: offset must not invent an inset.
    expect(keyboardInset(740, 370, 120, 2)).toBe(0);
    // Zoomed out below 1 likewise.
    expect(keyboardInset(740, 1480, 0, 0.5)).toBe(0);
    // Keyboard numbers at scale ~1 still measure the strip.
    expect(keyboardInset(740, 440, 0, 1)).toBe(300);
    expect(keyboardInset(740, 440, 0, 1.005)).toBe(300);
  });

  it('invalid numbers read as no inset', () => {
    expect(keyboardInset(Number.NaN, 440, 0)).toBe(0);
    expect(keyboardInset(740, Number.NaN, 0)).toBe(0);
    expect(keyboardInset(740, 440, 0, Number.NaN)).toBe(0);
  });
});
