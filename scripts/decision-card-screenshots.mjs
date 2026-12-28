/**
 * Capture simulated decision-card states (desktop + mobile
 * 390px) from apps/web/src/test/decision-card.html using the
 * real DecisionCard component. Simulated data only.
 *
 * Usage: node scripts/decision-card-screenshots.mjs [outDir]
 * Default outDir: ../kanso-relay-decision-card-screenshots
 * Chrome: $CHROME_BIN/$CHROME_PATH, system Chrome/Chromium,
 * or a Playwright browser cache (same discovery family as
 * the composer geometry driver).
 */
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..');
const webRoot = path.join(repoRoot, 'apps/web');
const outDir = path.resolve(process.argv[2]
  ?? path.join(repoRoot, '../kanso-relay-decision-card-screenshots'));

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN, process.env.CHROME_PATH,
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const caches = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(homedir(), '.cache/ms-playwright'),
  ].filter(Boolean);
  for (const cache of caches) {
    if (!existsSync(cache)) continue;
    for (const entry of readdirSync(cache).sort().reverse()) {
      for (const rel of [
        'chrome-linux/headless_shell', 'chrome-linux/chrome',
        'chrome-headless-shell-linux64/chrome-headless-shell',
      ]) {
        const candidate = path.join(cache, entry, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error('Chrome/Chromium not found; set CHROME_BIN');
}

async function buildHarness() {
  // Tailwind/PostCSS content paths resolve from cwd.
  process.chdir(webRoot);
  const require = createRequire(path.join(webRoot, 'package.json'));
  const { build } = require('vite');
  const dist = path.join(tmpdir(), `decision-card-harness-${process.pid}`);
  await build({
    configFile: path.join(webRoot, 'vite.config.ts'),
    root: webRoot, base: './', logLevel: 'silent',
    build: {
      outDir: dist, emptyOutDir: true,
      rollupOptions: {
        input: path.join(webRoot, 'src/test/decision-card.html'),
      },
    },
  });
  return dist;
}

async function serve(dist) {
  const types = {
    '.html': 'text/html', '.js': 'text/javascript',
    '.css': 'text/css', '.woff2': 'font/woff2',
  };
  const server = createServer((req, res) => {
    const rel = decodeURIComponent(
      new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
    ).replace(/^\//, '');
    const file = path.join(dist, rel);
    if (!file.startsWith(dist) || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      'content-type': types[path.extname(file)] ?? 'text/plain',
    }).end(readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    url: `http://127.0.0.1:${port}/src/test/decision-card.html`,
  };
}

async function capture(chrome, url, file, width, height) {
  // Async spawn: the harness server lives in this process,
  // so a synchronous spawn would starve its event loop.
  const result = await new Promise((resolve) => {
    const child = spawn(chrome, [
    '--headless', '--disable-gpu', '--no-sandbox',
    '--disable-dev-shm-usage', '--hide-scrollbars',
    // Loopback harness must bypass any ambient proxy, and no
    // --virtual-time-budget: the sending spinner's CSS
    // animation keeps virtual time from ever going idle.
    '--no-proxy-server',
    `--window-size=${width},${height}`,
    `--screenshot=${file}`, url,
    ], { timeout: 60_000 });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ status: 1, stderr: String(error) }));
    child.on('close', (status) => resolve({ status, stderr }));
  });
  if (result.status !== 0 || !existsSync(file)) {
    throw new Error(
      `screenshot failed (${width}px): ${result.stderr ?? ''}`);
  }
  console.log(`wrote ${file} (${width}x${height})`);
}

const dist = await buildHarness();
const { server, url } = await serve(dist);
try {
  mkdirSync(outDir, { recursive: true });
  const chrome = findChrome();
  await capture(chrome, url,
    path.join(outDir, 'decision-card-desktop.png'), 1280, 2400);
  await capture(chrome, url,
    path.join(outDir, 'decision-card-mobile-390.png'), 390, 4600);
  writeFileSync(path.join(outDir, 'README.md'), [
    '# Decision card screenshots — SIMULATED DATA',
    '',
    'Dữ liệu mô phỏng (simulated data only), không phải dữ liệu',
    'thật và không phải nghiệm thu trên bản thử. Ảnh chụp từ',
    'component DecisionCard thật qua harness',
    '`apps/web/src/test/decision-card.html` bằng',
    '`node scripts/decision-card-screenshots.mjs`.',
    '',
    '- `decision-card-desktop.png` — 1280px, đủ trạng thái:',
    '  đang chờ / đang gửi / đã chốt / hết hạn / đã hủy /',
    '  lỗi thử lại / không được ủy quyền / chữ dài + 8 phương án.',
    '- `decision-card-mobile-390.png` — cùng trạng thái ở 390px.',
    '',
  ].join('\n'));
  console.log(`wrote ${path.join(outDir, 'README.md')}`);
} finally {
  server.close();
}
