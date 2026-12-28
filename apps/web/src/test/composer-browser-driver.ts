/**
 * Headless-Chrome driver for the composer geometry suite:
 * builds the harness entry with Vite, serves it over loopback
 * HTTP (file:// blocks module scripts) and drives Chrome over
 * CDP. Split out of composer-geometry.browser.test.ts so the
 * suite itself stays under the ES-21 test ceiling while it
 * grows settled-state and touch regressions. Simulated data
 * only; never shipped in the app bundle.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { build } from 'vite';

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

export class Cdp {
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

export interface ComposerBrowser {
  cdp: Cdp;
  harnessUrl: string;
  workDir: string;
  close: () => Promise<void>;
}

async function serveHarness(
  outDir: string,
): Promise<{ url: string; server: Server }> {
  const types: Record<string, string> = {
    '.html': 'text/html', '.js': 'text/javascript',
    '.css': 'text/css',
  };
  const server = createServer((req, res) => {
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
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as { port: number };
  return {
    server,
    url: `http://127.0.0.1:${address.port}`
      + '/src/test/composer-geometry.html',
  };
}

async function launchChrome(
  workDir: string,
): Promise<{ cdp: Cdp; chrome: ChildProcess }> {
  const profile = path.join(workDir, 'profile');
  const chrome = spawn(findChrome(), [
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
  const cdp = new Cdp(ws);
  await cdp.send('Page.enable');
  // Touch taps in the suite must be real touch, not mouse.
  await cdp.send('Emulation.setTouchEmulationEnabled', {
    enabled: true, maxTouchPoints: 5,
  });
  return { cdp, chrome };
}

export async function startComposerBrowser(
  webRoot: string,
): Promise<ComposerBrowser> {
  const workDir = mkdtempSync(
    path.join(tmpdir(), 'composer-geometry-'));
  const outDir = path.join(workDir, 'dist');
  await build({
    configFile: path.join(webRoot, 'vite.config.ts'),
    root: webRoot,
    base: './',
    logLevel: 'silent',
    build: {
      outDir,
      emptyOutDir: true,
      rollupOptions: {
        input: path.join(
          webRoot, 'src/test/composer-geometry.html',
        ),
      },
    },
  });
  writeFileSync(path.join(workDir, 'dac-ta.pdf'), '%PDF simulated');
  const { url: harnessUrl, server } = await serveHarness(outDir);
  const { cdp, chrome } = await launchChrome(workDir);
  const close = async () => {
    // Ask Chrome to close itself so its child processes release
    // the profile directory; SIGTERM to the main process alone
    // leaves children writing into it and rmSync then fails
    // ENOTEMPTY on CI even though every test passed.
    await cdp.send('Browser.close').catch(() => undefined);
    if (chrome.exitCode === null) {
      const exited = new Promise((r) => chrome.once('exit', r));
      chrome.kill();
      await Promise.race([
        exited,
        new Promise((r) => { setTimeout(r, 5_000); }),
      ]);
    }
    server.close();
    // Retry while Chrome children finish flushing the profile;
    // a leftover temp dir is the OS's to clean, not a failure.
    for (let i = 0; i < 20; i += 1) {
      try {
        rmSync(workDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => { setTimeout(r, 500); });
      }
    }
  };
  return { cdp, harnessUrl, workDir, close };
}
