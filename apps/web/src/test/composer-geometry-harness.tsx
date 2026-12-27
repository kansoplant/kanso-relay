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
 *   terms would resolve to, into exactly the two stacked rules:
 *   the pill's bottom offset and the composer's bottom padding.
 *   When CDP does support the override, the test uses it and
 *   passes safe=0 here instead.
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
import '../index.css';

export interface ComposerGeometry {
  innerWidth: number;
  innerHeight: number;
  menuHeightVar: string;
  nav: { top: number; bottom: number; height: number };
  composer: { top: number; bottom: number };
  form: { top: number; bottom: number };
  targets: { name: string; height: number; width: number; hit: boolean }[];
}

declare global {
  interface Window {
    __composerFirstFrame?: ComposerGeometry;
    __measureComposer?: () => ComposerGeometry;
  }
}

function rectOf(el: Element) {
  const r = el.getBoundingClientRect();
  return { top: r.top, bottom: r.bottom, height: r.height, width: r.width };
}

function measure(): ComposerGeometry {
  const nav = document.querySelector('[data-mobile-bottom-nav]')!;
  const composer = document.querySelector('[data-message-composer]')!;
  const form = composer.querySelector('form')!;
  const controls: [string, Element][] = [
    ['attach', composer.querySelector('[aria-label="Đính kèm tệp"]')!],
    ['input', composer.querySelector('#message-composer-input')!],
    ['send', composer.querySelector('[aria-label="Gửi tin nhắn"]')!],
  ];
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    menuHeightVar: document.documentElement.style
      .getPropertyValue('--mobile-menu-height'),
    nav: rectOf(nav),
    composer: rectOf(composer),
    form: rectOf(form),
    targets: controls.map(([name, el]) => {
      const r = el.getBoundingClientRect();
      const hitEl = document.elementFromPoint(
        r.left + r.width / 2, r.top + r.height / 2,
      );
      return {
        name,
        height: r.height,
        width: r.width,
        hit: Boolean(hitEl?.closest('[data-message-composer]')),
      };
    }),
  };
}

const params = new URLSearchParams(window.location.search);
const menu = Number(params.get('menu') ?? '64');
const safe = Number(params.get('safe') ?? '0');
const simulation = [
  menu > 64
    ? `[data-mobile-bottom-nav]{min-height:${menu}px}`
    : '',
  safe > 0
    ? `[data-mobile-bottom-nav]{bottom:calc(12px + ${safe}px)}`
      + '[data-message-composer]{padding-bottom:'
      + `calc(12px + ${safe}px + var(--mobile-menu-height,64px) + 8px)}`
    : '',
].join('\n');
if (simulation.trim()) {
  const style = document.createElement('style');
  style.textContent = simulation;
  document.head.append(style);
}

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
          <p>Tin nhắn mô phỏng để kiểm tra hình học composer.</p>
        </div>
        <MessageComposer
          threadId="geometry-thread"
          contextKey="geometry"
          threadTitle="Hanah"
          send={async () => undefined}
          upload={async () => {
            throw new Error('simulated upload');
          }}
        />
      </div>
      </AppShellFrame>
    </StrictMode>,
  );
});

window.__measureComposer = measure;
// Synchronous pre-paint capture: layout effects (the measured
// menu height) have run, nothing has painted yet.
window.__composerFirstFrame = measure();
