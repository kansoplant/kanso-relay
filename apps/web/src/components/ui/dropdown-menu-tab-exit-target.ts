/**
 * Tab-exit focus target for DropdownMenu.
 *
 * Radix Menu preventDefaults Tab (and modal mode traps focus), so a
 * keyboard user cannot Tab out of an open menu at all. The WAI-APG menu
 * button pattern says Tab closes the menu and focus moves to the next
 * focusable element after the trigger (Shift+Tab: the previous one).
 * This module computes that element and lands focus on it safely;
 * dropdown-menu-tab-exit.tsx owns the Root/Trigger wrappers.
 */

const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), ' +
  'select:not([disabled]), textarea:not([disabled]), summary, ' +
  'audio[controls], video[controls], [contenteditable]:not([contenteditable="false"]), ' +
  '[tabindex]:not([tabindex="-1"])';

function hasNegativeTabIndex(element: HTMLElement): boolean {
  // Only an explicit tabindex counts: contenteditable/summary report a
  // default tabIndex of -1 in some DOMs yet are natively tabbable, while
  // a control with tabindex="-1" (or any negative value) is deliberately
  // removed from the Tab order and must never be a Tab-exit target.
  const attribute = element.getAttribute('tabindex');
  return attribute !== null && Number.parseInt(attribute, 10) < 0;
}

function isRendered(element: HTMLElement): boolean {
  // jsdom has no layout, so visibility is judged by computed style only,
  // never by offsetParent/getClientRects. display:none (or
  // content-visibility:hidden) on ANY ancestor hides the element — its
  // own computed display stays non-none — so walk up. visibility is
  // checked on the element alone: a child may legitimately override a
  // hidden ancestor back to visible. aria-hidden is deliberately not
  // filtered: a modal menu aria-hides the rest of the page while it is
  // open, and that lifts again as the menu closes.
  const visibility = window.getComputedStyle(element).visibility;
  if (visibility === 'hidden' || visibility === 'collapse') return false;
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.contentVisibility === 'hidden') {
      return false;
    }
  }
  return true;
}

function isInert(element: HTMLElement): boolean {
  return (
    element.closest('[inert]') !== null ||
    (element as HTMLElement & { inert?: boolean }).inert === true
  );
}

function isDisabled(element: HTMLElement): boolean {
  // :disabled also matches form controls inside a disabled fieldset
  // (except descendants of its first legend), whose own `disabled`
  // property stays false.
  return (
    (element as HTMLInputElement).disabled === true ||
    element.matches(':disabled')
  );
}

/** Programmatically focusable (tabIndex may be negative), used only for
 *  the trigger/dialog fallback — never as a Tab-order candidate. */
function isFocusableFallback(element: HTMLElement): boolean {
  return (
    element.isConnected &&
    !element.closest('[role="menu"], [hidden]') &&
    !isDisabled(element) &&
    !isInert(element) &&
    isRendered(element)
  );
}

function isTabbableCandidate(element: HTMLElement): boolean {
  return (
    !hasNegativeTabIndex(element) &&
    element.isConnected &&
    !element.closest('[role="menu"], [hidden]') &&
    !isDisabled(element) &&
    !isInert(element) &&
    isRendered(element)
  );
}

function tryFocus(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  try {
    element.focus();
  } catch {
    return false;
  }
  return document.activeElement === element;
}

function tabOrder(elements: HTMLElement[]): HTMLElement[] {
  const positive = elements
    .filter((el) => el.tabIndex > 0)
    .sort((a, b) => a.tabIndex - b.tabIndex);
  const rest = elements.filter((el) => el.tabIndex <= 0);
  return [...positive, ...rest];
}

/**
 * The element focus should land on when Tab (shiftKey=false) or
 * Shift+Tab closes the menu opened from `trigger`. Inside a modal
 * dialog the search stays within the dialog and wraps, matching the
 * dialog's own Tab trap; at the edge of the page the trigger itself is
 * returned (focus stays put rather than wrapping to the page start).
 */
export function findTabExitTarget(
  trigger: HTMLElement,
  shiftKey: boolean,
): HTMLElement {
  const dialog = trigger.closest<HTMLElement>('[role="dialog"][aria-modal="true"]');
  const scope: ParentNode = dialog ?? document;
  const candidates = tabOrder(
    Array.from(scope.querySelectorAll<HTMLElement>(TABBABLE)).filter(
      isTabbableCandidate,
    ),
  );
  if (candidates.length === 0) return trigger;

  let index = candidates.indexOf(trigger);
  if (index === -1) {
    // Trigger is not itself tabbable (e.g. tabIndex={-1}): use its
    // document position to find the neighbouring candidate.
    index = candidates.findIndex(
      (el) =>
        trigger.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
    if (shiftKey) return index > 0 ? candidates[index - 1] : (dialog ? candidates[candidates.length - 1] : trigger);
    return index === -1 ? (dialog ? candidates[0] : trigger) : candidates[index];
  }

  const neighbour = shiftKey ? candidates[index - 1] : candidates[index + 1];
  if (neighbour) return neighbour;
  if (!dialog) return trigger;
  return shiftKey ? candidates[candidates.length - 1] : candidates[0];
}

export function isTabExitKey(event: {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  nativeEvent: { isComposing: boolean };
}): boolean {
  return (
    event.key === 'Tab' &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.nativeEvent.isComposing
  );
}

export interface PendingTabExit {
  target: HTMLElement;
  trigger: HTMLElement;
  shiftKey: boolean;
  dialog: HTMLElement | null;
}

/**
 * Land focus after a Tab exit, safely. The target chosen at keydown may
 * be disabled, hidden, made inert or removed while the menu closes (or
 * its focus() may fail), so re-validate before focusing and fall back in
 * order: recomputed neighbour -> trigger -> modal dialog itself. Focus
 * must never be forced onto an invalid candidate or dropped to <body>
 * inside a modal dialog.
 */
export function focusPendingTabExit(pending: PendingTabExit): void {
  const attempted = new Set<HTMLElement>();
  const attempt = (element: HTMLElement | null, tabbable: boolean): boolean => {
    if (!element || attempted.has(element)) return false;
    attempted.add(element);
    const valid = tabbable
      ? isTabbableCandidate(element)
      : isFocusableFallback(element);
    return valid && tryFocus(element);
  };

  if (attempt(pending.target, pending.target !== pending.trigger)) return;
  if (pending.trigger.isConnected) {
    const recomputed = findTabExitTarget(pending.trigger, pending.shiftKey);
    if (attempt(recomputed, recomputed !== pending.trigger)) return;
  }
  if (attempt(pending.trigger, false)) return;
  attempt(pending.dialog, false);
}
