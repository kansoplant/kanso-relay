import * as React from 'react';
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';
import {
  findTabExitTarget,
  focusPendingTabExit,
  isTabExitKey,
  type PendingTabExit,
} from './dropdown-menu-tab-exit-target';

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
  const pendingTargetRef = React.useRef<PendingTabExit | null>(null);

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
      const trigger = triggerRef.current;
      pendingTargetRef.current = trigger
        ? {
            target: findTabExitTarget(trigger, event.shiftKey),
            trigger,
            shiftKey: event.shiftKey,
            dialog: trigger.closest<HTMLElement>(
              '[role="dialog"][aria-modal="true"]',
            ),
          }
        : null;
      setOpen(false);
      return true;
    },
    handleCloseAutoFocus: (event) => {
      const pending = pendingTargetRef.current;
      pendingTargetRef.current = null;
      if (!pending) return false;
      // Suppress Radix's focus return to the trigger; Tab exit has
      // already chosen where focus goes (with safe fallbacks).
      event.preventDefault();
      focusPendingTabExit(pending);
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
