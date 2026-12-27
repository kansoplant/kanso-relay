// @vitest-environment node
/**
 * Real-browser geometry regression for the Messenger composer /
 * floating mobile menu stack (PR #106 plan; Codex P2 on PR #107:
 * the jsdom suite can only assert class formulas arithmetically,
 * it cannot lay out). This suite builds the simulated harness in
 * src/test/composer-geometry-harness.tsx (real AppShellFrame +
 * MobileBottomNav + MessageComposer, simulated send/upload) with
 * Vite, then drives headless Chrome over CDP and asserts on real
 * getBoundingClientRect geometry at 360/375/390px, menu heights
 * 64/96px (200% text growth) and bottom safe-area 0/34px,
 * including the first painted frame (recorded pre-paint by the harness
 * after a synchronous render) and hit-testing the input /
 * attach / send controls so nothing covers them.
 *
 * Safe-area: Emulation.setSafeAreaInsetsOverride is tried first;
 * where the installed Chrome lacks it, the harness injects the
 * same inset into the two stacked rules (see harness header).
 *
 * Chrome discovery: $CHROME_BIN / $CHROME_PATH first, then
 * common Linux/macOS/Windows install paths (GitHub ubuntu
 * runners ship google-chrome; Windows installs under Program
 * Files or the per-user LocalAppData), then a Playwright
 * browser cache ($PLAYWRIGHT_BROWSERS_PATH, ~/.cache on
 * Linux/macOS, %LOCALAPPDATA% on Windows). Missing Chrome
 * fails the suite with a clear message instead of silently
 * skipping the only real layout check; set CHROME_BIN to the
 * chrome.exe / chrome binary path when it lives elsewhere.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync, mkdtempSync, readdirSync, readFileSync, rmSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ComposerGeometry } from '@/test/composer-geometry-harness';

const WEB_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '../../..',
);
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
  width: number, menu: number, safe: number,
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
      + `&case=${width}-${menu}-${safe}`,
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
  // Composer stays in flow at the frame bottom...
  expect(geo.composer.bottom).toBeCloseTo(VIEWPORT_HEIGHT, 0);
  // ...with its control row exactly 8px above the pill: no
  // overlap, no excess gap, at either menu height / safe-area.
  expect(geo.nav.top - geo.form.bottom).toBeCloseTo(8, 0);
  expect(geo.form.bottom).toBeLessThan(geo.nav.top);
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
            expect(Math.abs(settled.form.bottom - first.form.bottom))
              .toBeLessThanOrEqual(1);
          }
        }
      }, 120_000);
  }
});
