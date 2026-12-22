import * as React from 'react';
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';

/**
 * Tab-exit focus target for DropdownMenu.
 *
 * Radix Menu preventDefaults Tab (and modal mode traps focus), so a
 * keyboard user cannot Tab out of an open menu at all. The WAI-APG menu
 * button pattern says Tab closes the menu and focus moves to the next
 * focusable element after the trigger (Shift+Tab: the previous one).
 * This helper computes that element; dropdown-menu.tsx closes the menu
 * and focuses it instead of Radix's close-auto-focus back to the trigger.
 */

const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), ' +
  'select:not([disabled]), textarea:not([disabled]), summary, ' +
  'audio[controls], video[controls], [contenteditable]:not([contenteditable="false"]), ' +
  '[tabindex]:not([tabindex="-1"])';

function isTabbableCandidate(element: HTMLElement): boolean {
  if (element.closest('[role="menu"], [hidden]')) return false;
  if ((element as HTMLInputElement).disabled) return false;
  // jsdom has no layout, so visibility is judged by computed style only,
  // never by offsetParent/getClientRects. aria-hidden is deliberately
  // not filtered: a modal menu aria-hides the rest of the page while it
  // is open, and that lifts again as the menu closes.
  const style = window.getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden';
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


interface DropdownTabExit {
  registerTrigger: (element: HTMLElement | null) => void;
  /** Returns true when the key was a Tab exit and the menu is closing. */
  handleTabKeyDown: (event: React.KeyboardEvent) => boolean;
  /** Returns true when focus was moved to the Tab-exit target. */
  handleCloseAutoFocus: (event: Event) => boolean;
}

const DropdownTabExitContext = React.createContext<DropdownTabExit | null>(null);

export function useDropdownTabExitContext(): DropdownTabExit | null {
  return React.useContext(DropdownTabExitContext);
}

/**
 * Root wrapper: Radix alone traps Tab inside the open menu. This wrapper
 * owns the open state (controlled or not) so a Tab keydown in the content
 * can close the menu and land focus on the neighbouring focusable element
 * (see findTabExitTarget), per the WAI-APG menu button pattern.
 */
export function DropdownMenu({
  open,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const pendingTargetRef = React.useRef<HTMLElement | null>(null);

  const setOpen = (next: boolean) => {
    if (open === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const tabExit: DropdownTabExit = {
    registerTrigger: (element) => {
      triggerRef.current = element;
    },
    handleTabKeyDown: (event) => {
      if (!isTabExitKey(event)) return false;
      event.preventDefault();
      event.stopPropagation();
      pendingTargetRef.current = triggerRef.current
        ? findTabExitTarget(triggerRef.current, event.shiftKey)
        : null;
      setOpen(false);
      return true;
    },
    handleCloseAutoFocus: (event) => {
      const target = pendingTargetRef.current;
      pendingTargetRef.current = null;
      if (!target) return false;
      // Suppress Radix's focus return to the trigger; Tab exit has
      // already chosen where focus goes.
      event.preventDefault();
      target.focus();
      return true;
    },
  };

  return (
    <DropdownTabExitContext.Provider value={tabExit}>
      <DropdownMenuPrimitive.Root
        open={open ?? uncontrolledOpen}
        onOpenChange={setOpen}
        {...props}
      />
    </DropdownTabExitContext.Provider>
  );
}

export const DropdownMenuTrigger = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Trigger>
>((props, ref) => {
  const tabExit = useDropdownTabExitContext();
  return (
    <DropdownMenuPrimitive.Trigger
      {...props}
      ref={(node: HTMLButtonElement | null) => {
        tabExit?.registerTrigger(node);
        if (typeof ref === 'function') ref(node);
        else if (ref) (ref as React.MutableRefObject<unknown>).current = node;
      }}
    />
  );
});
DropdownMenuTrigger.displayName = DropdownMenuPrimitive.Trigger.displayName;
