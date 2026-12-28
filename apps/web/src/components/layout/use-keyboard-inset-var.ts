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
 * inset reads 0 and the normal stack applies. The variable is
 * removed on unmount; tokens.css carries a 0px safety net.
 */
import { useEffect } from 'react';

export function keyboardInset(
  innerHeight: number,
  visualHeight: number,
  visualOffsetTop: number,
): number {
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
