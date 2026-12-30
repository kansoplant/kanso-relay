/**
 * Real-browser geometry harness for the composer / floating-menu
 * stack (PR #106 plan, Codex P2 on PR #107). Rendered only by
 * composer-geometry.browser.test.ts, which builds this entry with
 * Vite and drives headless Chrome over CDP; never shipped in the
 * app bundle (nothing in main.tsx imports it).
 *
 * It mounts the real AppShellFrame (chat-thread outlet), the real
 * MobileBottomNav inside it and the real MessageComposer, with
 * simulated send/upload. Query params simulate the two layout
 * inputs jsdom cannot produce:
 * - `menu=96`: the pill grows past its 64px minimum, as at 200%
 *   text zoom (min-height override; useMeasuredHeightVar must
 *   publish the real 96px before first paint).
 * - `safe=34`: a 34px bottom safe-area inset. Headless Chrome
 *   cannot override env(safe-area-inset-bottom) on every version
 *   (Emulation.setSafeAreaInsetsOverride is absent in older
 *   builds), so the harness injects the same inset the env()
 *   terms would resolve to, into exactly the stacked rules:
 *   the menu pill's bottom offset, the composer pill's bottom
 *   offset and the timeline end padding. When CDP does support
 *   the override, the test uses it and passes safe=0 here.
 * - `keyboard=300`: publishes the --keyboard-inset value a
 *   300px on-screen keyboard would produce (scoped to the
 *   composer/timeline so the real hook's 0px publish on
 *   <html> does not mask the simulation).
 * - `__simulateVisualViewport(visualHeight, offsetTop, scale)`:
 *   runs the production keyboardInset arithmetic on simulated
 *   visual-viewport numbers (headless Chrome has no on-screen
 *   keyboard to open while pinch-zoomed) and publishes the
 *   result scoped like `keyboard=300`, so the geometry test
 *   proves pinch zoom alone lifts nothing while zoom plus a
 *   real keyboard seats the pill above the visible edge.
 * - `reply=1`, `send=ok|fail|slow`, `upload=ready|slow`:
 *   simulated reply bar and send/upload outcomes for the
 *   card-stack, error/retry and attachment states.
 *
 * The harness renders with flushSync and records bounding boxes
 * synchronously, before first paint (headless rAF is unreliable),
 * so the test can assert the first painted frame is already
 * uncovered and does not shift once settled.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import {
  AppShellFrame, CHAT_THREAD_OUTLET_CLASS,
} from '@/components/layout/app-shell-frame';
import { bottomNavDestinations } from '@/components/layout/mobile-bottom-nav';
import {
  COMPOSER_TIMELINE_END_PADDING_CLASS, MessageComposer,
} from '@/components/shared/message-composer';
import {
  keyboardInset,
} from '@/components/layout/use-keyboard-inset-var';
import '../index.css';

export interface Rect {
  top: number; bottom: number; left: number; right: number;
  height: number; width: number;
}

export interface ComposerGeometry {
  innerWidth: number;
  innerHeight: number;
  menuHeightVar: string;
  composerHeightVar: string;
  keyboardInsetVar: string;
  visualScale: number;
  nav: Rect;
  navDisplay: string;
  composer: Rect;
  composerPosition: string;
  form: Rect;
  formRadius: string;
  timelineLast: Rect;
  sendDisplay: string;
  sendDisabled: boolean;
  sendLabelVisible: boolean;
  activeId: string;
  lastPointerType: string;
  draft: string;
  inputScrollHeight: number;
  inputClientHeight: number;
  cards: { name: string; rect: Rect }[];
  targets: {
    name: string; height: number; width: number; hit: boolean;
    rect: Rect;
  }[];
}

declare global {
  interface Window {
    __composerFirstFrame?: ComposerGeometry;
    __measureComposer?: () => ComposerGeometry;
    __lastPointerType?: string;
    __scrollTimelineToBottom?: () => void;
    __simulateVisualViewport?: (
      visualHeight: number, offsetTop: number, scale: number,
    ) => number;
  }
}

function rectOf(el: Element): Rect {
  const r = el.getBoundingClientRect();
  return {
    top: r.top, bottom: r.bottom, left: r.left, right: r.right,
    height: r.height, width: r.width,
  };
}

function measure(): ComposerGeometry {
  const nav = document.querySelector('[data-mobile-bottom-nav]')!;
  const composer = document.querySelector('[data-message-composer]')!;
  const form = composer.querySelector('form')!;
  const input = composer.querySelector(
    '#message-composer-input') as HTMLTextAreaElement;
  const send = composer.querySelector(
    '[aria-label="Gửi tin nhắn"]') as HTMLButtonElement;
  const sendDisplay = window.getComputedStyle(send).display;
  const controls: [string, Element][] = [
    ['attach', composer.querySelector('[aria-label="Đính kèm tệp"]')!],
    ['input', input],
    ...(sendDisplay !== 'none'
      ? [['send', send] as [string, Element]] : []),
  ];
  const cardSelectors: [string, string][] = [
    ['reply', '[aria-label="Huỷ trả lời"]'],
    ['attachments', '[aria-label="Tệp đính kèm"]'],
    ['error', '[role="alert"]'],
  ];
  const cards = cardSelectors.flatMap(([name, selector]) => {
    const el = composer.querySelector(selector);
    if (!el) return [];
    const card = name === 'reply' ? el.parentElement! : el;
    return [{ name, rect: rectOf(card) }];
  });
  // Round up-arrow send has no text label (chốt 30/12/2026).
  const label = send.querySelector('span');
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    menuHeightVar: document.documentElement.style
      .getPropertyValue('--mobile-menu-height'),
    composerHeightVar: document.documentElement.style
      .getPropertyValue('--composer-height'),
    keyboardInsetVar: window.getComputedStyle(composer)
      .getPropertyValue('--keyboard-inset').trim(),
    visualScale: window.visualViewport?.scale ?? 1,
    nav: rectOf(nav),
    navDisplay: window.getComputedStyle(nav).display,
    composer: rectOf(composer),
    composerPosition: window.getComputedStyle(composer).position,
    form: rectOf(form),
    formRadius: window.getComputedStyle(form).borderTopLeftRadius,
    timelineLast: rectOf(
      document.querySelector('[data-last-message]')!),
    sendDisplay,
    sendDisabled: send.disabled,
    sendLabelVisible: label !== null
      && window.getComputedStyle(label).display !== 'none',
    activeId: (document.activeElement as HTMLElement)?.id ?? '',
    lastPointerType: window.__lastPointerType ?? '',
    draft: input.value,
    inputScrollHeight: input.scrollHeight,
    inputClientHeight: input.clientHeight,
    cards,
    targets: controls.map(([name, el]) => {
      const r = el.getBoundingClientRect();
      const hitEl = document.elementFromPoint(
        r.left + r.width / 2, r.top + r.height / 2,
      );
      return {
        name,
        height: r.height,
        width: r.width,
        rect: rectOf(el),
        hit: Boolean(hitEl?.closest('[data-message-composer]')),
      };
    }),
  };
}

const params = new URLSearchParams(window.location.search);
const menu = Number(params.get('menu') ?? '64');
const safe = Number(params.get('safe') ?? '0');
const keyboard = Number(params.get('keyboard') ?? '0');
const sendMode = params.get('send') ?? 'ok';
const uploadMode = params.get('upload') ?? 'ready';
const withReply = params.get('reply') === '1';
const simulation = [
  menu > 64
    ? `[data-mobile-bottom-nav]{min-height:${menu}px}`
    : '',
  safe > 0
    ? `[data-mobile-bottom-nav]{bottom:calc(12px + ${safe}px)}`
      + '[data-message-composer]{bottom:max('
      + `calc(12px + ${safe}px + var(--mobile-menu-height,64px) + 8px),`
      + 'calc(var(--keyboard-inset,0px) + 8px))}'
      + '[data-timeline]{padding-bottom:max('
      + `calc(12px + ${safe}px + var(--mobile-menu-height,64px) + 8px`
      + ' + var(--composer-height,52px) + 8px),'
      + 'calc(var(--keyboard-inset,0px) + 8px'
      + ' + var(--composer-height,52px) + 8px))}'
    : '',
  keyboard > 0
    ? `[data-message-composer],[data-timeline]`
      + `{--keyboard-inset:${keyboard}px}`
    : '',
].join('\n');
if (simulation.trim()) {
  const style = document.createElement('style');
  style.textContent = simulation;
  document.head.append(style);
}

const simulatedPart = {
  type: 'file' as const,
  assetId: '3f8a2c1e-0000-4000-8000-000000000040',
  filename: 'dac-ta.pdf', mimeType: 'application/pdf',
  sizeBytes: 2048, sha256: 'a'.repeat(64),
};

const root = createRoot(document.getElementById('root')!);
flushSync(() => {
  root.render(
    <StrictMode>
    <AppShellFrame
      sidebar={<div className="hidden md:block" />}
      headerTitle="Messenger"
      destinations={bottomNavDestinations({ messages: 'messages' })}
      activeRoute="messages"
      onNavigate={() => undefined}
      outletClassName={CHAT_THREAD_OUTLET_CLASS}
    >
      <div className="flex h-full min-h-0 flex-col">
        <div
          data-timeline
          className={
            'flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-4 '
            + COMPOSER_TIMELINE_END_PADDING_CLASS
          }
        >
          {Array.from({ length: 30 }, (_, i) => (
            <p key={i} {...(i === 29
              ? { 'data-last-message': true } : {})}>
              Tin nhắn mô phỏng {i + 1} để kiểm tra hình học composer.
            </p>
          ))}
        </div>
        <MessageComposer
          threadId="geometry-thread"
          contextKey="geometry"
          threadTitle="Hanah"
          replyTo={withReply
            ? { id: 'm1', label: 'Tin gốc mô phỏng' } : null}
          onCancelReply={() => undefined}
          send={async () => {
            if (sendMode === 'slow') {
              // Long enough for slow CI polling to observe sending.
              await new Promise((r) => { setTimeout(r, 3500); });
            }
            if (sendMode === 'fail') {
              throw new Error('Mạng chập chờn mô phỏng.');
            }
            return undefined;
          }}
          upload={async () => {
            if (uploadMode === 'slow') {
              await new Promise(() => {});
            }
            return simulatedPart;
          }}
        />
      </div>
      </AppShellFrame>
    </StrictMode>,
  );
});

// Record the real pointer type so touch regressions cannot
// pass through the mouse path unnoticed.
document.addEventListener('pointerdown', (event) => {
  window.__lastPointerType = event.pointerType;
}, true);
window.__measureComposer = measure;
window.__simulateVisualViewport = (visualHeight, offsetTop, scale) => {
  const inset = keyboardInset(
    window.innerHeight, visualHeight, offsetTop, scale,
  );
  for (const selector of ['[data-message-composer]', '[data-timeline]']) {
    document.querySelector<HTMLElement>(selector)?.style
      .setProperty('--keyboard-inset', `${inset}px`);
  }
  return inset;
};
window.__scrollTimelineToBottom = () => {
  const timeline = document.querySelector('[data-timeline]')!;
  timeline.scrollTop = timeline.scrollHeight;
};
// Synchronous pre-paint capture: layout effects (the measured
// menu height) have run, nothing has painted yet.
window.__composerFirstFrame = measure();
