import { useCallback, useEffect, useRef, useState } from 'react';
import { inertBackground, isModalViewport, reducedMotion } from './rail-slideover-dom';

/**
 * Slide-over state machine (M2): closed -> entering -> open ->
 * exiting -> closed. Transform + backdrop fade run
 * `--motion-normal`/`--ease-emphasized`; transitionend settles a
 * phase, a timer fallback settles it if the transition is missing.
 * Reduced motion (or no matchMedia) skips animation, keeps
 * focus/inert/Escape. Reopen during exiting cancels the exit;
 * crossing to xl mid-animation cancels into the static column
 * (tab preserved, inert dropped); crossing back re-applies inert.
 * Normal close drops inert, then returns focus to the opener.
 * `forceClose` is the security exception (grant loss, 401/403/404,
 * logout, identity/org/mode/thread change): immediate close,
 * timers cancelled, opener forgotten, no focus restore. Unmount
 * cleans timers/listeners/inert, never restores focus.
 */
export type RailPhase = 'closed' | 'entering' | 'open' | 'exiting';
const SETTLE_MS = 300;

export function useRailSlideover(resetDeps: unknown[]) {
  const [phase, setPhase] = useState<RailPhase>('closed');
  const [entered, setEntered] = useState(false);
  const [modal, setModal] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const phaseRef = useRef<RailPhase>('closed');
  const timerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  phaseRef.current = phase;
  const active = phase !== 'closed';

  const clearTimers = useCallback(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    timerRef.current = null; rafRef.current = null;
  }, []);

  const finishExit = useCallback(() => {
    clearTimers();
    phaseRef.current = 'closed';
    setPhase('closed'); setEntered(false);
    const opener = openerRef.current;
    openerRef.current = null;
    // Inert drops in the closed-phase effect cleanup; only then
    // can the opener take focus. Reopened meanwhile = stale, skip.
    window.setTimeout(() => {
      if (phaseRef.current === 'closed'
        && opener?.isConnected) opener.focus?.();
    }, 0);
  }, [clearTimers]);

  const settleLater = useCallback((fn: () => void) => {
    clearTimers();
    timerRef.current = window.setTimeout(fn, SETTLE_MS);
  }, [clearTimers]);

  const openRail = useCallback(() => {
    const current = phaseRef.current;
    if (current === 'entering' || current === 'open') return;
    if (current === 'exiting') {
      // Reopen mid-exit: cancel the exit, slide back in from the
      // current position; opener and tab content are preserved.
      clearTimers();
      phaseRef.current = 'entering'; setPhase('entering');
      setEntered(true);
      settleLater(() => { if (phaseRef.current === 'entering') setPhase('open'); });
      closeRef.current?.focus();
      return;
    }
    openerRef.current = document.activeElement as HTMLElement | null;
    if (reducedMotion() || !isModalViewport()) {
      phaseRef.current = 'open'; setPhase('open'); setEntered(true);
      return;
    }
    phaseRef.current = 'entering'; setPhase('entering');
    setEntered(false);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = requestAnimationFrame(() => {
        setEntered(true);
        settleLater(() => { if (phaseRef.current === 'entering') setPhase('open'); });
      });
    });
  }, [clearTimers, settleLater]);

  const closeRail = useCallback(() => {
    const current = phaseRef.current;
    if (current !== 'entering' && current !== 'open') return;
    if (reducedMotion() || !isModalViewport()) { finishExit(); return; }
    phaseRef.current = 'exiting'; setPhase('exiting');
    setEntered(false);
    settleLater(finishExit);
  }, [finishExit, settleLater]);

  /** Security exception: immediate, no animation, no focus restore. */
  const forceClose = useCallback(() => {
    clearTimers();
    openerRef.current = null;
    phaseRef.current = 'closed';
    setPhase('closed'); setEntered(false); setModal(false);
  }, [clearTimers]);

  const onTransitionEnd = useCallback(
    (event: { propertyName: string; target: EventTarget | null }) => {
      // Only the panel's own transform settles a phase.
      if (event.propertyName !== 'transform' || event.target !== containerRef.current) return;
      if (phaseRef.current === 'entering') {
        clearTimers(); phaseRef.current = 'open'; setPhase('open');
      } else if (phaseRef.current === 'exiting') finishExit();
    }, [clearTimers, finishExit]);

  // Context change: security close (see forceClose).
  useEffect(() => { forceClose(); }, resetDeps);
  // Unmount: cancel timers; never restore focus here.
  useEffect(() => () => { clearTimers(); openerRef.current = null; }, [clearTimers]);

  useEffect(() => {
    if (!active) { setModal(false); return; }
    if (isModalViewport()) closeRef.current?.focus();
    let restoreInert: (() => void) | null = null;
    const syncInert = () => {
      const nowModal = isModalViewport();
      setModal(nowModal);
      if (!nowModal) {
        // Crossed to xl: static column. Cancel any animation
        // into the open state, drop inert, keep tab/content.
        if (phaseRef.current === 'entering' || phaseRef.current === 'exiting') {
          clearTimers();
          phaseRef.current = 'open'; setPhase('open'); setEntered(true);
        }
        restoreInert?.(); restoreInert = null;
      } else if (!restoreInert && containerRef.current) {
        restoreInert = inertBackground(containerRef.current);
        const focused = document.activeElement;
        if (!containerRef.current.contains(focused)
          && !document.querySelector(
            '[role="dialog"][aria-modal="true"]:not([data-rail-panel])')
            ?.contains(focused)) {
          closeRef.current?.focus();
        }
      }
    };
    syncInert();
    const mql = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 1279px)') : null;
    mql?.addEventListener?.('change', syncInert);
    const nestedLayer = () => Array.from(document.querySelectorAll(
      '[role="dialog"][aria-modal="true"], [role="menu"]'))
      .find((el) => el !== containerRef.current) ?? null;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.defaultPrevented || event.isComposing
          || event.keyCode === 229 || nestedLayer()) return;
        closeRail();
        return;
      }
      if (event.key !== 'Tab' || !isModalViewport() || nestedLayer()) return;
      const items = Array.from(
        containerRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), a[href], input:not([disabled]), '
          + 'select:not([disabled]), textarea:not([disabled]), '
          + '[tabindex]:not([tabindex="-1"])') ?? [])
        .filter((el) => !el.closest('[hidden]'));
      if (items.length === 0) { event.preventDefault(); return; }
      const first = items[0]; const last = items[items.length - 1];
      const focused = document.activeElement as HTMLElement | null;
      if (!focused || !containerRef.current?.contains(focused)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && focused === first) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && focused === last) {
        event.preventDefault(); first.focus();
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!isModalViewport()) return;
      const target = event.target as Node | null;
      if (!target || containerRef.current?.contains(target)) return;
      if (nestedLayer()?.contains(target)) return;
      closeRef.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocusIn);
      mql?.removeEventListener?.('change', syncInert);
      restoreInert?.();
    };
  }, [active, clearTimers, closeRail]);

  return {
    phase, entered, modal,
    railOpen: phase === 'entering' || phase === 'open',
    openRail, closeRail, forceClose, onTransitionEnd,
    closeRef, containerRef,
  };
}
