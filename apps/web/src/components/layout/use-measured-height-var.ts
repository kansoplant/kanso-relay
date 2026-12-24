/**
 * Publish an element's real rendered height as a CSS variable on
 * <html> (Settings/Profile visual S1 re-review): the floating
 * bottom menu and the read-only footer are min-height pills that
 * grow past 64px/44px at 200% text zoom (wrapped "Sắp có" /
 * notice text), so every offset stacked above them — toast,
 * footer, outlet/timeline end padding, scroll-padding — must
 * follow the measured height, never a fixed 64px. tokens.css
 * carries the pre-measure fallback values; this hook overwrites
 * them inline while the element is mounted and removes the
 * inline value on unmount. A zero height (display:none on
 * desktop, jsdom) publishes nothing, keeping the fallback.
 */
import { useEffect, type RefObject } from 'react';

export function useMeasuredHeightVar(
  ref: RefObject<HTMLElement | null>,
  varName: '--mobile-menu-height' | '--readonly-footer-height',
): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const publish = () => {
      const height = el.getBoundingClientRect().height;
      if (height > 0) {
        root.style.setProperty(varName, `${height}px`);
      }
    };
    publish();
    if (typeof ResizeObserver === 'undefined') {
      return () => root.style.removeProperty(varName);
    }
    const observer = new ResizeObserver(publish);
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.style.removeProperty(varName);
    };
  }, [ref, varName]);
}
