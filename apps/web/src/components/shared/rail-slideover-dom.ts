/**
 * DOM helpers for the rail slide-over: viewport/motion checks and
 * background inerting (ancestor level by level, so a nested dialog
 * rendered inside the rail stays interactive).
 */
export const isModalViewport = () =>
  typeof window.matchMedia !== 'function'
  || window.matchMedia('(max-width: 1279px)').matches;
export const reducedMotion = () =>
  typeof window.matchMedia !== 'function'
  || window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Inert everything outside the slide-over, ancestor level by
 *  level, so a nested dialog inside the rail stays interactive. */
export function inertBackground(container: HTMLElement) {
  const restore: Array<() => void> = [];
  let node: HTMLElement | null = container;
  while (node && node !== document.body) {
    const parent: HTMLElement | null = node.parentElement;
    if (!parent) break;
    for (const sibling of Array.from(parent.children)) {
      if (sibling === node || !(sibling instanceof HTMLElement)) continue;
      if (sibling.hasAttribute('inert')) continue;
      // The backdrop must stay clickable to close the panel.
      if (sibling.hasAttribute('data-rail-backdrop')) continue;
      sibling.setAttribute('inert', '');
      restore.push(() => sibling.removeAttribute('inert'));
    }
    node = parent;
  }
  return () => restore.forEach((fn) => fn());
}

