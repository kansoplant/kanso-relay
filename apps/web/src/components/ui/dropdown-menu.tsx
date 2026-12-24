import * as React from 'react';
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';
import { cn } from '@/lib/utils';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  useDropdownTabExitContext,
} from './dropdown-menu-tab-exit';

/**
 * DropdownMenu — the only new dependency approved for the pre-Settings
 * shared-components slice (Owner, 2026-12-21): Radix DropdownMenu.
 * Radix owns the menu semantics: trigger aria-haspopup/aria-expanded,
 * ArrowUp/ArrowDown/Home/End, typeahead, Escape returning focus to the
 * trigger, and outside-pointer dismissal. Two gaps are patched here:
 * stacking (content uses --z-popover, which sits above --z-modal so a
 * menu opened inside a dialog is not covered by the dialog backdrop)
 * and Tab exit (Radix traps Tab; the Root/Trigger wrappers in
 * dropdown-menu-tab-exit.tsx close the menu and move focus to the
 * neighbouring focusable element, per the WAI-APG menu pattern).
 * This file only styles those
 * primitives with KANSO Soft Neutral tokens; it holds no business logic.
 * Destructive actions stay in their own group after a separator and use
 * variant="destructive" — colour is paired with the item's text label.
 */
const DropdownMenuGroup = DropdownMenuPrimitive.Group;
const DropdownMenuPortal = DropdownMenuPrimitive.Portal;
const DropdownMenuSub = DropdownMenuPrimitive.Sub;
const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup;

const contentClassName =
  'z-[var(--z-popover)] min-w-48 overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-1)] text-[var(--text-primary)] shadow-[var(--shadow-md)] outline-none';

const itemClassName =
  'relative flex min-h-[var(--touch-target-min)] cursor-default select-none items-center gap-[var(--space-2)] rounded-[var(--radius-sm)] px-[var(--space-2)] py-[var(--space-1)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] outline-none transition-colors focus:bg-[var(--bg-hover)] data-[disabled]:pointer-events-none data-[disabled]:text-[var(--state-disabled-text)] [&_svg]:pointer-events-none [&_svg]:size-[var(--icon-sm)] [&_svg]:shrink-0';

/**
 * IME guard: while a composition is active (e.g. Vietnamese Telex/VNI
 * typeahead), Enter confirms the composition and Escape cancels it —
 * neither may activate an item or close the menu. Radix does not check
 * isComposing, so stop those keys before they reach its handlers.
 */
function guardImeKeys(event: React.KeyboardEvent) {
  if (!event.nativeEvent.isComposing) return;
  if (event.key === 'Enter' || event.key === ' ' || event.key === 'Escape') {
    event.stopPropagation();
  }
}

const DropdownMenuContent = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content>
>(({ className, sideOffset = 4, onKeyDownCapture, onCloseAutoFocus, ...props }, ref) => {
  const tabExit = useDropdownTabExitContext();
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        ref={ref}
        sideOffset={sideOffset}
        className={cn(contentClassName, className)}
        onKeyDownCapture={(event) => {
          guardImeKeys(event);
          onKeyDownCapture?.(event);
          if (!event.defaultPrevented) tabExit?.handleTabKeyDown(event);
        }}
        onCloseAutoFocus={(event) => {
          if (!tabExit?.handleCloseAutoFocus(event)) onCloseAutoFocus?.(event);
        }}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  );
});
DropdownMenuContent.displayName = DropdownMenuPrimitive.Content.displayName;

const DropdownMenuSubContent = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.SubContent>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent>
>(({ className, onKeyDownCapture, ...props }, ref) => {
  const tabExit = useDropdownTabExitContext();
  return (
    <DropdownMenuPrimitive.SubContent
      ref={ref}
      className={cn(contentClassName, className)}
      onKeyDownCapture={(event) => {
        guardImeKeys(event);
        onKeyDownCapture?.(event);
        if (!event.defaultPrevented) tabExit?.handleTabKeyDown(event);
      }}
      {...props}
    />
  );
});
DropdownMenuSubContent.displayName = DropdownMenuPrimitive.SubContent.displayName;

export interface DropdownMenuItemProps
  extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> {
  inset?: boolean;
  /** Destructive items render in the error colour; keep them grouped
   *  after a DropdownMenuSeparator. */
  variant?: 'default' | 'destructive';
}

const DropdownMenuItem = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Item>,
  DropdownMenuItemProps
>(({ className, inset, variant = 'default', ...props }, ref) => (
  <DropdownMenuPrimitive.Item
    ref={ref}
    data-variant={variant}
    className={cn(
      itemClassName,
      inset && 'pl-[var(--space-8)]',
      variant === 'destructive' &&
        'text-[var(--status-error)] focus:bg-[var(--status-error-bg)]',
      className,
    )}
    {...props}
  />
));
DropdownMenuItem.displayName = DropdownMenuPrimitive.Item.displayName;

const DropdownMenuCheckboxItem = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.CheckboxItem>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.CheckboxItem>
>(({ className, children, checked, ...props }, ref) => (
  <DropdownMenuPrimitive.CheckboxItem
    ref={ref}
    checked={checked}
    className={cn(itemClassName, 'pl-[var(--space-8)]', className)}
    {...props}
  >
    <span className="absolute left-[var(--space-2)] flex size-[var(--icon-sm)] items-center justify-center">
      <DropdownMenuPrimitive.ItemIndicator>
        <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4 12.5l5 5L20 6.5" />
        </svg>
      </DropdownMenuPrimitive.ItemIndicator>
    </span>
    {children}
  </DropdownMenuPrimitive.CheckboxItem>
));
DropdownMenuCheckboxItem.displayName = DropdownMenuPrimitive.CheckboxItem.displayName;

const DropdownMenuRadioItem = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.RadioItem>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem>
>(({ className, children, ...props }, ref) => (
  <DropdownMenuPrimitive.RadioItem
    ref={ref}
    className={cn(itemClassName, 'pl-[var(--space-8)]', className)}
    {...props}
  >
    <span className="absolute left-[var(--space-2)] flex size-[var(--icon-sm)] items-center justify-center">
      <DropdownMenuPrimitive.ItemIndicator>
        <svg aria-hidden viewBox="0 0 24 24" fill="currentColor">
          <circle cx="12" cy="12" r="5" />
        </svg>
      </DropdownMenuPrimitive.ItemIndicator>
    </span>
    {children}
  </DropdownMenuPrimitive.RadioItem>
));
DropdownMenuRadioItem.displayName = DropdownMenuPrimitive.RadioItem.displayName;

const DropdownMenuLabel = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> & { inset?: boolean }
>(({ className, inset, ...props }, ref) => (
  <DropdownMenuPrimitive.Label
    ref={ref}
    className={cn(
      'px-[var(--space-2)] py-[var(--space-1)] text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] font-semibold text-[var(--text-secondary)]',
      inset && 'pl-[var(--space-8)]',
      className,
    )}
    {...props}
  />
));
DropdownMenuLabel.displayName = DropdownMenuPrimitive.Label.displayName;

const DropdownMenuSeparator = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <DropdownMenuPrimitive.Separator
    ref={ref}
    className={cn('-mx-[var(--space-1)] my-[var(--space-1)] h-px bg-[var(--border-default)]', className)}
    {...props}
  />
));
DropdownMenuSeparator.displayName = DropdownMenuPrimitive.Separator.displayName;

const DropdownMenuShortcut = ({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) => (
  <span
    className={cn('ml-auto text-[length:var(--text-caption1)] tracking-widest text-[var(--text-muted)]', className)}
    {...props}
  />
);
DropdownMenuShortcut.displayName = 'DropdownMenuShortcut';

const DropdownMenuSubTrigger = React.forwardRef<
  React.ElementRef<typeof DropdownMenuPrimitive.SubTrigger>,
  React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger> & { inset?: boolean }
>(({ className, inset, children, ...props }, ref) => (
  <DropdownMenuPrimitive.SubTrigger
    ref={ref}
    className={cn(itemClassName, inset && 'pl-[var(--space-8)]', 'data-[state=open]:bg-[var(--bg-hover)]', className)}
    {...props}
  >
    {children}
    <svg aria-hidden viewBox="0 0 24 24" className="ml-auto" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 5l7 7-7 7" />
    </svg>
  </DropdownMenuPrimitive.SubTrigger>
));
DropdownMenuSubTrigger.displayName = DropdownMenuPrimitive.SubTrigger.displayName;

export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
};
