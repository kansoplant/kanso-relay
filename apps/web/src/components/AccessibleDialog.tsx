import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';

export interface AccessibleDialogProps {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  children: ReactNode;
  /** Element to focus first; defaults to the first focusable control. */
  initialFocusRef?: React.RefObject<HTMLElement>;
  /**
   * Panel width (Settings visual S2): `md` confirm 448, `form`
   * 512 (invite/create), `lg` wide 672 (member/agent detail).
   * Every dialog is a centred modal on sm+ and a bottom sheet
   * sliding up below sm (Owner 2026-12-25) — there is no
   * slide-over/drawer presentation any more.
   */
  size?: 'md' | 'form' | 'lg';
  /**
   * Structured body: the child owns padding/scroll/footer
   * (header px20 py16 border-b, form p20, footer border-t).
   * Default wraps children in a padded scroll area.
   */
  structured?: boolean;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Modal dialog with the accessibility behaviour the M9 UI requires:
 * focus moves in on open, Tab/Shift+Tab stay trapped inside, Escape and
 * backdrop click close, and focus returns to the opener on close.
 * When dialogs nest (a confirm or step-up over a detail modal) only
 * the topmost one — the last dialog panel in document order — acts
 * on Escape/Tab, so one keypress never closes two layers.
 * KANSO tokens only; no emoji icons.
 */
export function AccessibleDialog({
  open,
  title,
  description,
  onClose,
  children,
  initialFocusRef,
  size = 'md',
  structured = false,
}: AccessibleDialogProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<Element | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement;
    const panel = panelRef.current;
    const first =
      initialFocusRef?.current ?? panel?.querySelector<HTMLElement>(FOCUSABLE) ?? panel;
    first?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      // Nested dialogs: only the topmost panel handles the key.
      // Panels render inline (no portal), so document order is
      // stacking order — a confirm inside a detail modal and a
      // step-up rendered after it both come last.
      const panels = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      if (panels.length > 1 && panels[panels.length - 1] !== panelRef.current) return;
      // A control inside already handled this key (e.g. SearchInput
      // clearing its query on Escape): the dialog must not also act.
      if (event.defaultPrevented) return;
      // Escape mid-IME-composition belongs to the IME (it cancels the
      // composition); it must not close the dialog. keyCode 229 is the
      // legacy "IME processing" signal some browsers still send.
      if (event.key === 'Escape' && (event.isComposing || event.keyCode === 229)) return;
      if (event.key === 'Escape') {
        // IME composition: Escape cancels the composition, not the dialog.
        if (event.isComposing) return;
        // A menu open inside the dialog is the topmost layer: its own
        // Escape handler closes only the menu. This capture listener
        // must not also close the dialog underneath it.
        const target = event.target;
        if (target instanceof Element && target.closest('[role="menu"]')) return;
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !panelRef.current) return;
      // Same layering as Escape: a menu open inside the dialog owns Tab
      // (it closes and moves focus within the dialog); the trap here
      // must not pre-empt it — in particular its empty-items branch
      // would preventDefault the key before the menu sees it.
      const tabTarget = event.target;
      if (tabTarget instanceof Element && tabTarget.closest('[role="menu"]')) return;
      const items = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE))
        .filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const firstItem = items[0];
      const lastItem = items[items.length - 1];
      // Focus outside the panel (e.g. the detail modal under a
      // confirm) must come back in, not walk the background.
      if (!panelRef.current.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? lastItem : firstItem).focus();
      } else if (event.shiftKey && document.activeElement === firstItem) {
        event.preventDefault();
        lastItem.focus();
      } else if (!event.shiftKey && document.activeElement === lastItem) {
        event.preventDefault();
        firstItem.focus();
      }
    };
    // Bubble phase on purpose, not capture: controls inside the dialog
    // get first claim on Escape (SearchInput clears its query and stops
    // propagation; a nested menu closes itself) and the dialog closes
    // only on an Escape that reaches the document unhandled. Capture
    // here would pre-empt every inner handler.
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      const opener = openerRef.current;
      if (opener instanceof HTMLElement && document.contains(opener)) opener.focus();
    };
    // initialFocusRef is read once on open by design.
  }, [open]);

  if (!open) return null;

  const widthCls = size === 'lg' ? 'max-w-[672px]'
    : size === 'form' ? 'max-w-[512px]' : 'max-w-[448px]';
  return (
    <div
      data-dialog-backdrop
      className="fixed inset-0 z-[var(--z-modal)] flex items-end justify-center bg-[var(--overlay-backdrop)] animate-[dialog-backdrop-in_var(--motion-normal)_var(--ease-standard)] motion-reduce:animate-none sm:items-center sm:p-[var(--space-4)]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        className={`flex max-h-[92dvh] w-full ${widthCls} flex-col overflow-hidden rounded-t-[var(--radius-lg)] border border-b-0 border-[var(--border-default)] bg-[var(--bg-surface)] pb-[env(safe-area-inset-bottom)] shadow-[var(--shadow-lg)] outline-none animate-[dialog-sheet-in_var(--motion-normal)_var(--ease-emphasized)] motion-reduce:animate-none sm:max-h-[calc(100dvh-var(--space-8))] sm:rounded-[var(--radius-md)] sm:border-b sm:pb-0 sm:animate-[dialog-modal-in_var(--motion-normal)_var(--ease-emphasized)]`}
      >
        <div aria-hidden className="flex shrink-0 justify-center pt-[var(--space-2)] sm:hidden">
          <span className="h-1 w-10 rounded-[var(--radius-pill)] bg-[var(--border-strong)]" />
        </div>
        <div className="flex shrink-0 items-start justify-between gap-[var(--space-3)] border-b border-[var(--border-default)] px-[var(--space-5)] py-[var(--space-4)]">
          <div className="min-w-0">
            <h2
              id={titleId}
              className="text-[length:var(--text-title-md)] leading-[var(--leading-title-md)] font-semibold text-[var(--text-primary)]"
            >
              {title}
            </h2>
            {description && (
              <p
                id={descriptionId}
                className="mt-[var(--space-1)] break-words text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]"
              >
                {description}
              </p>
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onClose}
            aria-label="Đóng"
            className="size-10 shrink-0 text-[var(--icon-color)]"
          >
            <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </Button>
        </div>
        {structured ? (
          <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-[var(--space-5)]">{children}</div>
        )}
      </div>
    </div>
  );
}
