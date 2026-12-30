// @vitest-environment node
// Real-browser geometry regression (PR #106/#107/#109), CDP
// Chrome via src/test/composer-browser-driver.ts. Simulated
// data only. "Settled" below means geometry sampled until it
// stops moving, never a second read in the same frame.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  afterAll, beforeAll, describe, expect, it,
} from 'vitest';
import type { ComposerGeometry } from '@/test/composer-geometry-harness';
import {
  startComposerBrowser, type Cdp, type ComposerBrowser,
} from '@/test/composer-browser-driver';

const WEB_ROOT = path.resolve(path.dirname(
  fileURLToPath(import.meta.url)), '../../..');
const VIEWPORT_HEIGHT = 740;

let browser: ComposerBrowser | undefined;
let cdp: Cdp | undefined;
let harnessUrl = '';
let workDir = '';

beforeAll(async () => {
  browser = await startComposerBrowser(WEB_ROOT);
  cdp = browser.cdp;
  harnessUrl = browser.harnessUrl;
  workDir = browser.workDir;
}, 180_000);

afterAll(async () => {
  await browser?.close();
});

/**
 * Settled geometry: sample until composer/nav/form rects and
 * the published height vars are identical across three
 * consecutive samples 50ms apart. A single re-read right after
 * the first frame proves nothing about layout shift, so the
 * browser gate must not call that "settled".
 */
async function waitSettledGeometry(
  label: string,
): Promise<ComposerGeometry> {
  let previous = '';
  let stable = 0;
  for (let i = 0; i < 200; i += 1) {
    const geo = await measureNow();
    const key = JSON.stringify([
      geo.composer, geo.nav, geo.form, geo.sendDisplay,
      geo.menuHeightVar, geo.composerHeightVar,
    ]);
    stable = key === previous ? stable + 1 : 0;
    previous = key;
    if (stable >= 2) return geo;
    await new Promise((r) => { setTimeout(r, 50); });
  }
  throw new Error(`geometry never settled: ${label}`);
}

async function measureCase(
  width: number, menu: number, safe: number, extra = '',
): Promise<{ first: ComposerGeometry; settled: ComposerGeometry }> {
  const client = cdp!;
  await client.send('Emulation.setDeviceMetricsOverride', {
    width, height: VIEWPORT_HEIGHT, deviceScaleFactor: 2, mobile: true,
  });
  // Real safe-area override where Chrome supports it; otherwise
  // the harness injects the same inset into the stacked rules.
  const override = await client.send(
    'Emulation.setSafeAreaInsetsOverride',
    { insets: { top: 0, left: 0, bottom: safe, right: 0 } },
  );
  const simulatedSafe = override.error ? safe : 0;
  await client.send('Page.navigate', {
    url: `${harnessUrl}?menu=${menu}&safe=${simulatedSafe}`
      + `&case=${width}-${menu}-${safe}${extra}`,
  });
  let ready = false;
  for (let i = 0; i < 200 && !ready; i += 1) {
    ready = await client.evaluate<boolean>(
      'Boolean(window.__composerFirstFrame)',
    ).catch(() => false);
    if (!ready) await new Promise((r) => { setTimeout(r, 50); });
  }
  if (!ready) {
    throw new Error(
      `geometry harness never became ready at ${width}px `
      + `menu=${menu} safe=${safe}`,
    );
  }
  const first = await client.evaluate<ComposerGeometry>(
    'window.__composerFirstFrame',
  );
  const settled = await waitSettledGeometry(
    `${width}px menu=${menu} safe=${safe}${extra}`,
  );
  return { first, settled };
}

function expectGeometry(
  geo: ComposerGeometry, width: number, menu: number, safe: number,
) {
  expect(geo.innerWidth).toBe(width);
  expect(geo.innerHeight).toBe(VIEWPORT_HEIGHT);
  // Measured height published (layout phase), not fallback.
  expect(parseFloat(geo.menuHeightVar)).toBeCloseTo(geo.nav.height, 0);
  expect(geo.nav.height).toBeGreaterThanOrEqual(menu);
  if (menu > 64) expect(geo.nav.height).toBeCloseTo(menu, 0);
  // Pill floats 12px + safe-area above the viewport bottom.
  expect(geo.nav.bottom).toBeCloseTo(
    VIEWPORT_HEIGHT - 12 - safe, 0,
  );
  // Composer pill: fixed, 12px edges, 8px above menu pill.
  expect(geo.composerPosition).toBe('fixed');
  expect(geo.composer.left).toBeCloseTo(12, 0);
  expect(geo.composer.right).toBeCloseTo(width - 12, 0);
  expect(geo.nav.top - geo.composer.bottom).toBeCloseTo(8, 0);
  expect(geo.form.bottom).toBeCloseTo(geo.composer.bottom, 0);
  expect(geo.sendDisplay).toBe('none');
  // Measured composer height published before paint.
  expect(parseFloat(geo.composerHeightVar))
    .toBeCloseTo(geo.composer.height, 0);
  for (const target of geo.targets) {
    expect(target.height, target.name).toBeGreaterThanOrEqual(44);
    expect(target.width, target.name).toBeGreaterThanOrEqual(44);
    // Hit test: control centre is inside the composer.
    expect(target.hit, target.name).toBe(true);
  }
}

describe('composer geometry in a real browser (simulated data)', () => {
  for (const width of [360, 375, 390]) {
    it(`composer clears the pill at ${width}px, menu 64/96, safe 0/34`,
      async () => {
        for (const menu of [64, 96]) {
          for (const safe of [0, 34]) {
            const { first, settled } = await measureCase(
              width, menu, safe,
            );
            expectGeometry(first, width, menu, safe);
            expectGeometry(settled, width, menu, safe);
            expect(Math.abs(settled.composer.bottom
              - first.composer.bottom)).toBeLessThanOrEqual(1);
            expect(Math.abs(settled.composer.top - first.composer.top))
              .toBeLessThanOrEqual(1);
          }
        }
      }, 120_000);
  }

});

async function openCase(extra: string, width = 375) {
  const { settled } = await measureCase(width, 64, 0, extra);
  return settled;
}

async function measureNow(): Promise<ComposerGeometry> {
  return cdp!.evaluate<ComposerGeometry>('window.__measureComposer()');
}

async function waitFor(
  probe: string, label: string,
): Promise<ComposerGeometry> {
  for (let i = 0; i < 200; i += 1) {
    if (await cdp!.evaluate<boolean>(probe)) {
      // Return geometry measured after the probe held and the
      // layout stopped moving, not a sample from before it.
      return waitSettledGeometry(label);
    }
    await new Promise((r) => { setTimeout(r, 50); });
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function clickAt(x: number, y: number) {
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp!.send('Input.dispatchMouseEvent', {
      type, x, y, button: 'left', clickCount: 1,
    });
  }
}

async function selectorPoint(selector: string) {
  // Wait visible: hidden send reads 0x0, clicks at 0,0.
  let point = { x: 0, y: 0 };
  for (let i = 0; i < 200; i += 1) {
    point = await cdp!.evaluate<{ x: number; y: number }>(
      `(() => { const r = document.querySelector(${
        JSON.stringify(selector)}).getBoundingClientRect();`
      + ' return { x: r.left + r.width / 2,'
      + ' y: r.top + r.height / 2, w: r.width }; })()',
    );
    if ((point as { w?: number }).w) break;
    await new Promise((r) => { setTimeout(r, 50); });
  }
  return point;
}

async function clickSelector(selector: string) {
  const point = await selectorPoint(selector);
  await clickAt(point.x, point.y);
}

/** Real touch tap (pointerType "touch"), not a mouse click:
 *  the focus-keeping handler branches on pointer type, so a
 *  mouse-only suite cannot regress the touch path. */
async function tapSelector(selector: string) {
  const point = await selectorPoint(selector);
  await cdp!.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: point.x, y: point.y, id: 1 }],
  });
  await cdp!.send('Input.dispatchTouchEvent', {
    type: 'touchEnd', touchPoints: [],
  });
}

async function typeText(text: string) {
  await cdp!.send('Input.insertText', { text });
}

async function pressKey(key: string, code: string, modifiers = 0) {
  for (const type of ['keyDown', 'keyUp']) {
    await cdp!.send('Input.dispatchKeyEvent', {
      type, key, code, modifiers,
      text: code === 'Enter' && type === 'keyDown' ? '\r' : undefined,
      windowsVirtualKeyCode: code === 'Enter' ? 13 : 8,
    });
  }
}

async function waitComposerHeight() {
  await waitFor(
    "Math.abs(parseFloat(document.documentElement.style"
    + ".getPropertyValue('--composer-height')) - document"
    + ".querySelector('[data-message-composer]')"
    + '.getBoundingClientRect().height) <= 1', 'composer height');
}

async function attachSimulatedFile() {
  await cdp!.send('DOM.enable');
  const doc = await cdp!.send('DOM.getDocument');
  const rootId = (doc.result?.root as { nodeId: number }).nodeId;
  const found = await cdp!.send('DOM.querySelector', {
    nodeId: rootId, selector: 'input[type="file"]',
  });
  await cdp!.send('DOM.setFileInputFiles', {
    nodeId: (found.result as { nodeId: number }).nodeId,
    files: [path.join(workDir, 'dac-ta.pdf')],
  });
}

describe('mobile composer pill states in a real browser (simulated)', () => {
  it('send appears with text only, pill height unchanged', async () => {
    const empty = await openCase('&state=empty');
    expect(empty.sendDisplay).toBe('none');
    await clickSelector('#message-composer-input');
    await typeText('   ');
    let geo = await measureNow();
    expect(geo.sendDisplay).toBe('none'); // whitespace only
    await typeText('Chào Hanah');
    geo = await waitFor(
      "getComputedStyle(document.querySelector("
      + "'[aria-label=\"Gửi tin nhắn\"]')).display !== 'none'",
      'send button appears');
    expect(geo.sendDisplay).not.toBe('none');
    expect(geo.composer.height).toBeCloseTo(empty.composer.height, 0);
    for (const target of geo.targets) {
      expect(target.height, target.name).toBeGreaterThanOrEqual(44);
      expect(target.width, target.name).toBeGreaterThanOrEqual(44);
      expect(target.hit, target.name).toBe(true);
    }
    const attach1 = geo.targets.find((t) => t.name === 'attach')!;
    const input1 = geo.targets.find((t) => t.name === 'input')!;
    // One line: text box hugs the attach button, same row.
    expect(input1.rect.left - attach1.rect.right).toBeLessThanOrEqual(4);
    expect(Math.abs(input1.rect.top - attach1.rect.top))
      .toBeLessThanOrEqual(6);
    await cdp!.evaluate(`(() => {
      const el = document.querySelector('#message-composer-input');
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    geo = await measureNow();
    expect(geo.draft).toBe('');
    expect(geo.sendDisplay).toBe('none');
  }, 120_000);

  it('wrap multiline grows pill, 24px radius, last message clear', async () => {
    const empty = await openCase('&state=wrap');
    await clickSelector('#message-composer-input');
    await typeText('Dòng dài tự tràn xuống dòng hai mà không cần '
      + 'ký tự xuống dòng nào trong tin nhắn mô phỏng này cả');
    let geo = await waitFor(
      "getComputedStyle(document.querySelector('[data-composer-pill]'))"
      + ".borderTopLeftRadius === '24px'", 'multiline pill settles');
    expect(geo.draft).not.toContain('\n');
    expect(geo.composer.height).toBeGreaterThan(empty.composer.height);
    expect(geo.formRadius).toBe('24px');
    const send = geo.targets.find((t) => t.name === 'send')!;
    expect(send.height).toBeGreaterThanOrEqual(44);
    const attach = geo.targets.find((t) => t.name === 'attach')!;
    const input = geo.targets.find((t) => t.name === 'input')!;
    // Multiline: text full width, buttons own row below it.
    expect(input.rect.left - geo.form.left).toBeLessThanOrEqual(8);
    expect(geo.form.right - input.rect.right).toBeLessThanOrEqual(8);
    expect(attach.rect.top).toBeGreaterThanOrEqual(input.rect.bottom - 1);
    expect(send.rect.top).toBeGreaterThanOrEqual(input.rect.bottom - 1);
    expect(attach.rect.left - geo.form.left).toBeLessThanOrEqual(8);
    expect(geo.form.right - send.rect.right).toBeLessThanOrEqual(8);
    await waitComposerHeight();
    await cdp!.evaluate('window.__scrollTimelineToBottom()');
    geo = await measureNow();
    expect(geo.timelineLast.bottom)
      .toBeLessThanOrEqual(geo.composer.top - 4);
    expect(geo.timelineLast.bottom)
      .toBeGreaterThanOrEqual(geo.composer.top - 16);
    await cdp!.evaluate(`(() => {
      const el = document.querySelector('#message-composer-input');
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, Array.from({ length: 20 },
        (_, i) => 'dòng ' + i).join(String.fromCharCode(10)));
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    geo = await waitFor(
      "document.querySelector('#message-composer-input')"
      + '.clientHeight >= 128', 'textarea cap');
    expect(geo.inputClientHeight).toBeLessThanOrEqual(129);
    expect(geo.inputScrollHeight).toBeGreaterThan(geo.inputClientHeight);
    expect(geo.formRadius).toBe('24px');
  }, 120_000);

  it('attachment-only send; uploading alone shows no send', async () => {
    await openCase('&state=uploading&upload=slow');
    await attachSimulatedFile();
    let geo = await waitFor(
      "document.body.textContent.includes('Đang tải lên')",
      'uploading chip');
    expect(geo.sendDisplay).toBe('none');
    expect(geo.cards.map((c) => c.name)).toContain('attachments');

    await openCase('&state=ready&upload=ready');
    await attachSimulatedFile();
    geo = await waitFor(
      "document.querySelector('[aria-label=\"Gửi tin nhắn\"]')"
      + ".style.display !== 'none' && getComputedStyle("
      + "document.querySelector('[aria-label=\"Gửi tin nhắn\"]')"
      + ").display !== 'none'", 'ready send button');
    expect(geo.draft).toBe('');
    expect(geo.sendDisplay).not.toBe('none');
    expect(geo.sendDisabled).toBe(false);
  }, 120_000);

  it('reply + error cards float 8px above pill, draft/focus kept', async () => {
    await openCase('&state=error&reply=1&send=fail');
    await clickSelector('#message-composer-input');
    await typeText('Tin sẽ lỗi mô phỏng');
    await clickSelector('[aria-label="Gửi tin nhắn"]');
    const geo = await waitFor(
      "Boolean(document.querySelector('[role=\"alert\"]'))",
      'error card');
    expect(geo.draft).toBe('Tin sẽ lỗi mô phỏng');
    expect(geo.activeId).toBe('message-composer-input');
    expect(geo.sendDisplay).not.toBe('none');
    const reply = geo.cards.find((c) => c.name === 'reply')!;
    const error = geo.cards.find((c) => c.name === 'error')!;
    expect(error.rect.bottom).toBeLessThanOrEqual(geo.form.top - 7);
    expect(reply.rect.bottom).toBeLessThanOrEqual(error.rect.top - 7);
    await waitComposerHeight();
    await cdp!.evaluate('window.__scrollTimelineToBottom()');
    const scrolled = await measureNow();
    expect(scrolled.timelineLast.bottom)
      .toBeLessThanOrEqual(scrolled.composer.top - 4);
  }, 120_000);

  it('keyboard inset: pill on keyboard, focus survives pointer send', async () => {
    const geo0 = await openCase('&state=keyboard&keyboard=300');
    // Pill 8px above keyboard top; menu below that line.
    expect(geo0.composer.bottom).toBeCloseTo(VIEWPORT_HEIGHT - 308, 0);
    expect(geo0.nav.top).toBeGreaterThan(VIEWPORT_HEIGHT - 300);
    await clickSelector('#message-composer-input');
    await typeText('Gõ tiếp sau khi gửi');
    await clickSelector('[aria-label="Gửi tin nhắn"]');
    const geo = await waitFor(
      "document.querySelector('#message-composer-input').value === ''",
      'draft cleared');
    expect(geo.activeId).toBe('message-composer-input');
    expect(geo.sendDisplay).toBe('none');
    expect(geo.composer.bottom).toBeCloseTo(VIEWPORT_HEIGHT - 308, 0);
    await typeText('Tin hai');
    await pressKey('Enter', 'Enter');
    const geo2 = await waitFor(
      "document.querySelector('#message-composer-input').value === ''",
      'enter send cleared');
    expect(geo2.activeId).toBe('message-composer-input');
  }, 120_000);

  it('pinch zoom alone lifts nothing; zoom + keyboard does',
    async () => {
      const base = await openCase('&state=zoom');
      // Simulated visual-viewport numbers through the production
      // arithmetic (no on-screen keyboard in headless Chrome):
      // 2x pinch zoom alone, visual height halves to 370.
      let inset = await cdp!.evaluate<number>(
        'window.__simulateVisualViewport(370, 0, 2)');
      expect(inset).toBe(0);
      let geo = await waitSettledGeometry('pinch zoom alone');
      expect(parseFloat(geo.keyboardInsetVar)).toBe(0);
      expect(geo.composer.bottom).toBeCloseTo(base.composer.bottom, 0);
      // Same 2x zoom with a real 300px keyboard: visual height
      // (740-300)/2 = 220, layout inset 520, pill bottom 8px
      // above the visible bottom edge at layout y=220.
      inset = await cdp!.evaluate<number>(
        'window.__simulateVisualViewport(220, 0, 2)');
      expect(inset).toBe(520);
      geo = await waitSettledGeometry('zoom plus keyboard');
      expect(parseFloat(geo.keyboardInsetVar)).toBe(520);
      expect(geo.composer.bottom).toBeCloseTo(220 - 8, 0);
      // Real pinch zoom in Chrome (no keyboard): the hook must
      // publish 0px at scale 2, not the old 370px mid-screen lift.
      await openCase('&state=pinch');
      await cdp!.send('Emulation.setPageScaleFactor', {
        pageScaleFactor: 2,
      });
      try {
        geo = await waitFor(
          'window.visualViewport && window.visualViewport.scale === 2',
          'real pinch zoom scale');
        expect(geo.visualScale).toBe(2);
        expect(parseFloat(geo.keyboardInsetVar)).toBe(0);
      } finally {
        await cdp!.send('Emulation.setPageScaleFactor', {
          pageScaleFactor: 1,
        });
      }
    }, 120_000);

  it('touch tap send submits and keeps textarea focus', async () => {
    await openCase('&state=touch');
    await tapSelector('#message-composer-input');
    let geo = await measureNow();
    expect(geo.lastPointerType).toBe('touch');
    expect(geo.activeId).toBe('message-composer-input');
    await typeText('Chạm gửi bằng touch');
    geo = await waitFor(
      "getComputedStyle(document.querySelector("
      + "'[aria-label=\"Gửi tin nhắn\"]')).display !== 'none'",
      'touch send button appears');
    expect(geo.sendDisplay).not.toBe('none');
    await tapSelector('[aria-label="Gửi tin nhắn"]');
    geo = await waitFor(
      "document.querySelector('#message-composer-input').value === ''",
      'touch send cleared draft');
    // The tap really took the touch path, the form submitted
    // (draft cleared, send hidden) and focus never fell to body.
    expect(geo.lastPointerType).toBe('touch');
    expect(geo.activeId).toBe('message-composer-input');
    expect(geo.sendDisplay).toBe('none');
    await typeText('Gõ tiếp sau touch');
    geo = await measureNow();
    expect(geo.draft).toBe('Gõ tiếp sau touch');
  }, 120_000);

  it('slow send keeps button visible/disabled and focus', async () => {
    await openCase('&state=slow&send=slow');
    await clickSelector('#message-composer-input');
    await typeText('Đang gửi mô phỏng');
    await clickSelector('[aria-label="Gửi tin nhắn"]');
    const during = await waitFor(
      "document.querySelector('[aria-label=\"Gửi tin nhắn\"]')"
      + '.disabled', 'sending disabled');
    expect(during.sendDisplay).not.toBe('none');
    expect(during.activeId).toBe('message-composer-input');
    const done = await waitFor(
      "document.querySelector('#message-composer-input').value === ''",
      'slow send done');
    expect(done.activeId).toBe('message-composer-input');
    expect(done.sendDisplay).toBe('none');
  }, 120_000);

  it('desktop pill: static, 24px margins, round send, no menu', async () => {
    const geo = await openCase('&state=desktop', 1280);
    expect(geo.composerPosition).toBe('static');
    expect(geo.navDisplay).toBe('none');
    // Pill full width minus 24px margins, fully rounded.
    expect(geo.form.left).toBeCloseTo(24, 0);
    expect(geo.form.right).toBeCloseTo(1280 - 24, 0);
    expect(parseFloat(geo.formRadius))
      .toBeGreaterThanOrEqual(geo.form.height / 2 - 1);
    // Empty draft: no send button, and never a text label.
    expect(geo.sendDisplay).toBe('none');
    expect(geo.sendLabelVisible).toBe(false);
    expect(geo.composer.bottom).toBeCloseTo(VIEWPORT_HEIGHT, 0);
    expect(geo.form.bottom).toBeCloseTo(VIEWPORT_HEIGHT - 20, 0);
  }, 120_000);
});
