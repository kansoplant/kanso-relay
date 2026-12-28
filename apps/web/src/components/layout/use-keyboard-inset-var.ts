/**
 * Publish how much of the layout viewport the on-screen
 * keyboard covers as `--keyboard-inset` on <html> (mobile
 * composer pill plan, mục 5). With
 * `interactive-widget=resizes-visual` the layout viewport keeps
 * its height when the keyboard opens and only the visual
 * viewport shrinks, so the covered strip is
 * innerHeight - visualViewport.height - visualViewport.offsetTop.
 * The composer bottom formula takes the max of its normal
 * stack above the floating menu and `keyboard-inset + 8px`, so
 * the pill sits just above the keyboard while the menu stays
 * covered by it, as in the Owner's reference screenshots.
 * Where the browser instead resizes the layout viewport, the
 * inset reads 0 and the normal stack applies. Pinch zoom also
 * shrinks the visual viewport, but that is not a keyboard, and
 * a keyboard can also open while zoomed, so scale alone must
 * not decide. The strip the keyboard covers on screen is
 * innerHeight - visualHeight * scale: pinch zoom alone leaves
 * it at ~0 (visualHeight is innerHeight / scale), while a real
 * keyboard makes it positive at any scale. Only then does the
 * layout-space inset above apply, seating the pill 8px above
 * the visible bottom edge; zooming to read never lifts it.
 * The variable is removed on unmount; tokens.css carries a
 * 0px safety net.
 */
import { useEffect } from 'react';

export function keyboardInset(
  innerHeight: number,
  visualHeight: number,
  visualOffsetTop: number,
  scale = 1,
): number {
  if (!Number.isFinite(scale) || scale <= 0) return 0;
  // Screen-space strip covered by a real keyboard. Pinch zoom
  // alone: visualHeight * scale ≈ innerHeight, so ~0. Zoomed
  // with a keyboard: visualHeight is (innerHeight - keyboard)
  // / scale, so this recovers the keyboard height. The 2px
  // tolerance absorbs visual-viewport rounding.
  const covered = innerHeight - visualHeight * scale;
  if (!Number.isFinite(covered) || covered <= 2) return 0;
  // Layout-space distance from the visible bottom edge to the
  // layout bottom: the fixed pill's bottom offset that seats
  // it just above the keyboard at any scale/pan.
  const inset = innerHeight - visualHeight - visualOffsetTop;
  return Number.isFinite(inset) && inset > 0 ? inset : 0;
}

export function useKeyboardInsetVar(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const publish = () => {
      const inset = keyboardInset(
        window.innerHeight, viewport.height, viewport.offsetTop,
        viewport.scale,
      );
      root.style.setProperty('--keyboard-inset', `${inset}px`);
    };
    publish();
    viewport.addEventListener('resize', publish);
    viewport.addEventListener('scroll', publish);
    window.addEventListener('resize', publish);
    return () => {
      viewport.removeEventListener('resize', publish);
      viewport.removeEventListener('scroll', publish);
      window.removeEventListener('resize', publish);
      root.style.removeProperty('--keyboard-inset');
    };
  }, []);
}
