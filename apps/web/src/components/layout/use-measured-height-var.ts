/**
 * Publish an element's real rendered height as a CSS variable on
 * <html> (Settings/Profile visual S1 re-review): the floating
 * bottom menu and the read-only footer are min-height pills that
 * grow past 64px/44px at 200% text zoom (wrapped "Sắp có" /
 * notice text), so every offset stacked above them — toast,
 * composer, footer, outlet/timeline end padding,
 * scroll-padding — must follow the measured height, never a
 * fixed 64px.
 *
 * The first measure runs synchronously in the layout phase
 * (useLayoutEffect, before paint), so the variable already
 * carries the real height — including >64px at 200% text — in
 * the first painted frame and nothing stacked above the pill is
 * covered for one frame. This app is a client-only SPA (no
 * SSR), so useLayoutEffect needs no DOM-environment fallback;
 * do not move the first measure back to useEffect (passive,
 * after paint). ResizeObserver keeps the value current after
 * mount (text zoom, rotation, label wrapping). The 64px/44px
 * values in tokens.css are only a safety net for the
 * not-yet-measured state (no JavaScript yet, or a zero height
 * from display:none on desktop / jsdom, which publishes
 * nothing); they do not prevent first-frame overlap when the
 * pill is taller than the fallback. The inline value is
 * removed on unmount.
 */
import { useLayoutEffect, type RefObject } from 'react';

export function useMeasuredHeightVar(
  ref: RefObject<HTMLElement | null>,
  varName: '--mobile-menu-height' | '--readonly-footer-height'
    | '--composer-height',
): void {
  useLayoutEffect(() => {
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
