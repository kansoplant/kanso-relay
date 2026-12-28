// @vitest-environment node
// Real-browser geometry regression (PR #106/#107), CDP Chrome.
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ComposerGeometry } from '@/test/composer-geometry-harness';

const WEB_ROOT = path.resolve(path.dirname(
  fileURLToPath(import.meta.url)), '../../..');
const VIEWPORT_HEIGHT = 740;

function windowsChromeCandidates(): string[] {
  const roots = [
    process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA, process.env.ProgramW6432,
  ].filter((p): p is string => Boolean(p));
  const rels = [
    path.join('Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join('Chromium', 'Application', 'chrome.exe'),
  ];
  return roots.flatMap((root) => rels.map((rel) => path.join(root, rel)));
}

function playwrightCaches(): string[] {
  const caches = [process.env.PLAYWRIGHT_BROWSERS_PATH];
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    caches.push(path.join(process.env.LOCALAPPDATA, 'ms-playwright'));
  }
  caches.push(path.join(homedir(), '.cache', 'ms-playwright'));
  caches.push(path.join(
    homedir(), 'Library', 'Caches', 'ms-playwright',
  ));
  return caches.filter((p): p is string => Boolean(p));
}

function findChrome(): string {
  const candidates = [
    process.env.CHROME_BIN, process.env.CHROME_PATH,
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ...windowsChromeCandidates(),
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  for (const cache of playwrightCaches()) {
    if (!existsSync(cache)) continue;
    for (const entry of readdirSync(cache).sort().reverse()) {
      for (const rel of [
        'chrome-linux/headless_shell', 'chrome-linux/chrome',
        path.join('chrome-win', 'headless_shell.exe'),
        path.join('chrome-win', 'chrome.exe'),
        path.join('chrome-win64', 'chrome.exe'),
        path.join(
          'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium',
        ),
        path.join(
          'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS',
          'Chromium',
        ),
      ]) {
        const candidate = path.join(cache, entry, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error(
    'composer geometry check needs Chrome/Chromium: install Chrome '
    + 'or set CHROME_BIN to the chrome binary path '
    + '(on Windows, e.g. '
    + 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe)',
  );
}

interface CdpReply {
  result?: Record<string, unknown>;
  error?: { message: string };
}

class Cdp {
  private seq = 0;
  private pending = new Map<number, (reply: CdpReply) => void>();

  constructor(private ws: WebSocket) {
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as
        { id?: number } & CdpReply;
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)!(msg);
        this.pending.delete(msg.id);
      }
    };
  }

  send(method: string, params: Record<string, unknown> = {}) {
    const id = ++this.seq;
    return new Promise<CdpReply>((resolve) => {
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const reply = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    const result = reply.result?.result as
      { value?: T; description?: string } | undefined;
    if (reply.error || !result || 'description' in result
      && result.value === undefined) {
      throw new Error(
        `evaluate failed: ${reply.error?.message
          ?? result?.description ?? expression}`,
      );
    }
    return result.value as T;
  }
}

let chrome: ChildProcess | undefined;
let cdp: Cdp | undefined;
let server: Server | undefined;
let harnessUrl = '';
let workDir = '';

/** file:// blocks module scripts (CORS), so serve the built
 *  harness over loopback HTTP for the duration of the suite. */
async function serveHarness(outDir: string): Promise<string> {
  const types: Record<string, string> = {
    '.html': 'text/html', '.js': 'text/javascript',
    '.css': 'text/css',
  };
  server = createServer((req, res) => {
    const rel = decodeURIComponent(
      new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
    ).replace(/^\//, '');
    const file = path.join(outDir, rel);
    if (!file.startsWith(outDir) || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'content-type': types[path.extname(file)] ?? 'text/plain',
    }).end(readFileSync(file));
  });
  await new Promise<void>((resolve) => {
    server!.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`
    + '/src/test/composer-geometry.html';
}

async function launchChrome(): Promise<Cdp> {
  const profile = path.join(workDir, 'profile');
  chrome = spawn(findChrome(), [
    '--headless', '--disable-gpu', '--no-sandbox',
    '--disable-dev-shm-usage',
    // Keep timers/rendering unthrottled between navigations:
    // the harness records first-frame geometry from rAF.
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  let port = '';
  for (let i = 0; i < 200 && !port; i += 1) {
    if (existsSync(portFile)) {
      port = readFileSync(portFile, 'utf8').split('\n')[0];
    } else {
      await new Promise((r) => { setTimeout(r, 100); });
    }
  }
  if (!port) throw new Error('Chrome DevTools port never appeared');
  const targets = await (await fetch(
    `http://127.0.0.1:${port}/json/list`,
  )).json() as { webSocketDebuggerUrl: string }[];
  const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('CDP websocket failed'));
  });
  const client = new Cdp(ws);
  await client.send('Page.enable');
  return client;
}

beforeAll(async () => {
  workDir = mkdtempSync(path.join(tmpdir(), 'composer-geometry-'));
  const outDir = path.join(workDir, 'dist');
  await build({
    configFile: path.join(WEB_ROOT, 'vite.config.ts'),
    root: WEB_ROOT,
    base: './',
    logLevel: 'silent',
    build: {
      outDir,
      emptyOutDir: true,
      rollupOptions: {
        input: path.join(
          WEB_ROOT, 'src/test/composer-geometry.html',
        ),
      },
    },
  });
  writeFileSync(path.join(workDir, 'dac-ta.pdf'), '%PDF simulated');
  harnessUrl = await serveHarness(outDir);
  cdp = await launchChrome();
}, 180_000);

afterAll(async () => {
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise((r) => chrome!.once('exit', r));
    chrome.kill();
    await Promise.race([
      exited,
      new Promise((r) => { setTimeout(r, 5_000); }),
    ]);
  }
  server?.close();
  if (workDir) {
    rmSync(workDir, {
      recursive: true, force: true, maxRetries: 10, retryDelay: 200,
    });
  }
});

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
  const settled = await client.evaluate<ComposerGeometry>(
    'window.__measureComposer()',
  );
  return { first, settled };
}

function expectGeometry(
  geo: ComposerGeometry, width: number, menu: number, safe: number,
) {
  expect(geo.innerWidth).toBe(width);
  expect(geo.innerHeight).toBe(VIEWPORT_HEIGHT);
  // Measured height published (layout phase), not the fallback:
  // the variable equals the pill's real height (66px at the 64px
  // minimum once padding/border are laid out; exactly the forced
  // 96px in the grown case).
  expect(parseFloat(geo.menuHeightVar)).toBeCloseTo(geo.nav.height, 0);
  expect(geo.nav.height).toBeGreaterThanOrEqual(menu);
  if (menu > 64) expect(geo.nav.height).toBeCloseTo(menu, 0);
  // Pill floats 12px + safe-area above the viewport bottom.
  expect(geo.nav.bottom).toBeCloseTo(
    VIEWPORT_HEIGHT - 12 - safe, 0,
  );
  // Composer is its own floating pill: fixed, 12px from both
  // edges, bottom exactly 8px above the menu pill (chat shows
  // in the gap, no shared background), at either menu height /
  // safe-area. Empty state: no visible send button.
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
    // Hit test: the topmost element at the control centre is
    // inside the composer, i.e. the pill does not cover it.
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
            // First painted frame already uncovered...
            expectGeometry(first, width, menu, safe);
            // ...and settled geometry identical within 1px.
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
    const geo = await measureNow();
    if (await cdp!.evaluate<boolean>(probe)) return geo;
    await new Promise((r) => { setTimeout(r, 50); });
  }
  process.stdout.write(`\n::error::timeout ${label} `
    + `${JSON.stringify(await measureNow().catch(() => null))}\n`);
  throw new Error(`timed out waiting for ${label}`);
}

async function clickAt(x: number, y: number) {
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp!.send('Input.dispatchMouseEvent', {
      type, x, y, button: 'left', clickCount: 1,
    });
  }
}

async function clickSelector(selector: string) {
  // Wait for a visible target: measuring a hidden send
  // button on a slow machine reads 0x0 and clicks at 0,0.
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
  await clickAt(point.x, point.y);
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

  it('slow send keeps button visible/disabled and focus', async () => {
    await openCase('&state=slow&send=slow');
    await clickSelector('#message-composer-input');
    await typeText('Đang gửi mô phỏng');
    await clickSelector('[aria-label="Gửi tin nhắn"]');
    const during = await waitFor(
      "document.querySelector('[aria-label=\"Gửi tin nhắn\"]')"
      + '.disabled', 'sending disabled');
    process.stdout.write(`\n::error::slow during `
      + `${JSON.stringify(during)}\n`);
    expect(during.sendDisplay).not.toBe('none');
    expect(during.activeId).toBe('message-composer-input');
    const done = await waitFor(
      "document.querySelector('#message-composer-input').value === ''",
      'slow send done');
    expect(done.activeId).toBe('message-composer-input');
    expect(done.sendDisplay).toBe('none');
  }, 120_000);

  it('desktop footer unchanged: static, labelled send, no menu', async () => {
    const geo = await openCase('&state=desktop', 1280);
    process.stdout.write(`\n::error::desktop ${JSON.stringify(geo)}\n`);
    expect(geo.composerPosition).toBe('static');
    expect(geo.navDisplay).toBe('none');
    expect(geo.sendDisplay).not.toBe('none');
    expect(geo.sendLabelVisible).toBe(true);
    expect(geo.composer.bottom).toBeCloseTo(VIEWPORT_HEIGHT, 0);
  }, 120_000);
});
