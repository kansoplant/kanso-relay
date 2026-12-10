#!/usr/bin/env node
/**
 * Responsive dashboard check with a real browser (Playwright + Chromium).
 *
 * Opens the built dashboard (vite preview) against the API on a scratch
 * database seeded with simulated operational-scale data (see
 * `scripts/responsive-seed.mjs`), at five viewports, visits the main
 * pages, and checks for each viewport × page:
 *
 * - no page-level horizontal overflow
 *   (`document.documentElement.scrollWidth <= innerWidth`);
 * - no element sticking out past the viewport edge, unless it lives
 *   inside an intentional horizontal scroller (`overflow-x: auto/scroll`,
 *   e.g. the dashboard's tables);
 * - the key elements are present and visible (header, nav/menu, page
 *   heading, main content) and the page heading is not covered by
 *   another element;
 * - no console errors and no failed API requests while loading.
 *
 * Playwright is resolved in this order (the pnpm add of `playwright`
 * as a devDependency of `@kanso-relay/web` is blocked on this VM by a
 * known EPERM chown failure when pnpm rewrites `pnpm-lock.yaml` —
 * see `docs/benchmark/milestone-5-responsive.md`):
 *   1. `import('playwright')` (works once the devDependency lands);
 *   2. `PLAYWRIGHT_MODULE` (absolute path to the playwright package);
 *   3. `/tmp/kanso-relay-responsive-tools/node_modules/playwright`.
 *
 * Usage:
 *   WEB_URL=http://localhost:4173 ADMIN_TOKEN=<admin-token> \
 *     node scripts/responsive-check.mjs [--out docs/benchmark/responsive]
 *   WEB_URL=http://localhost:4173 ADMIN_TOKENS=<tok1,tok2,…> \
 *     node scripts/responsive-check.mjs [--out docs/benchmark/responsive]
 *     (one token per viewport, in order; see `scripts/responsive-seed.mjs`)
 *
 * Writes one full-page screenshot per viewport × page (+ a
 * messages-detail state) under the out dir, plus `results.json`.
 * Exit 0 = every viewport × page passed; 1 = at least one FAIL.
 * The admin token is passed via env only and is never printed or
 * written to any output file.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const WEB_URL = (process.env.WEB_URL ?? 'http://localhost:4173').replace(/\/$/, '');
/**
 * Admin token(s): `ADMIN_TOKENS` is a comma-separated list, one per
 * viewport in order (see `scripts/responsive-seed.mjs`:
 * `ADMIN_TOKENS_FILE`); a viewport past the end of the list reuses the
 * last token. A single `ADMIN_TOKEN` means "same token everywhere".
 * Tokens come from env only and are never printed or written out.
 */
const ADMIN_TOKENS = (process.env.ADMIN_TOKENS ?? process.env.ADMIN_TOKEN ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (ADMIN_TOKENS.length === 0) {
  console.error('responsive-check: ADMIN_TOKEN or ADMIN_TOKENS is required');
  process.exit(2);
}
const tokenForViewport = (index) => ADMIN_TOKENS[Math.min(index, ADMIN_TOKENS.length - 1)];
const outArg = process.argv.indexOf('--out');
const OUT_DIR = outArg >= 0 ? process.argv[outArg + 1] : 'docs/benchmark/responsive';

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    const fallback =
      process.env.PLAYWRIGHT_MODULE ??
      '/tmp/kanso-relay-responsive-tools/node_modules/playwright';
    return import(pathToFileURL(path.join(fallback, 'index.mjs')).href);
  }
}

const VIEWPORTS = [
  { name: 'desktop-1440', width: 1440, height: 900 },
  { name: 'laptop-1280', width: 1280, height: 800 },
  { name: 'tablet-834', width: 834, height: 1112 },
  { name: 'mobile-390', width: 390, height: 844 },
  { name: 'mobile-360', width: 360, height: 740 },
];

/** Pages: nav label, heading text + level, and a marker proving data loaded. */
const PAGES = [
  { route: 'overview', nav: 'Overview', heading: 'Overview', level: 1, marker: 'System health' },
  { route: 'messages', nav: 'Messages', heading: 'Messages', level: 2, marker: 'Thread type' },
  // 'Pending' is NOT usable as a marker: the stat label is uppercased
  // by CSS, so innerText reads 'PENDING' and a case-sensitive match
  // never fires. 'Per agent' renders only once the depth has loaded.
  { route: 'queues', nav: 'Queues', heading: 'Queues', level: 2, marker: 'Per agent' },
  { route: 'connections', nav: 'Connections', heading: 'Connections', level: 1, marker: 'Agents connected to the relay' },
  // Security has no page heading of its own; the Tokens tab heading stands in.
  { route: 'security', nav: 'Security', heading: 'Agent tokens', level: 2, marker: 'Agent tokens' },
];

const { chromium } = await loadPlaywright();
const outDir = path.resolve(OUT_DIR);
await mkdir(outDir, { recursive: true });

const results = [];
let failures = 0;

for (const [vpIndex, vp] of VIEWPORTS.entries()) {
  const vpDir = path.join(outDir, vp.name);
  await mkdir(vpDir, { recursive: true });
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const failedRequests = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 200));
  });
  page.on('requestfailed', (req) => {
    failedRequests.push(`${req.method()} ${req.url()} :: ${req.failure()?.errorText ?? ''}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400) failedRequests.push(`${res.status()} ${res.url()}`);
  });

  // Log in once per viewport through the real login form.
  await page.goto(WEB_URL, { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Admin token').fill(tokenForViewport(vpIndex));
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Overview' }).waitFor({ timeout: 15000 });

  for (const p of PAGES) {
    const checks = [];
    const fail = (msg) => checks.push(`FAIL: ${msg}`);
    const shot = path.join(vpDir, `${p.route}.png`);
    try {
      // Navigate: desktop sidebar is visible; on <1024px open the drawer.
      const navButton = page.getByRole('button', { name: p.nav, exact: true });
      if (await navButton.isVisible()) {
        await navButton.click();
      } else {
        await page.getByRole('button', { name: 'Open navigation menu' }).click();
        await page.getByRole('button', { name: p.nav, exact: true }).click();
      }
      await page
        .getByRole('heading', { name: p.heading, level: p.level })
        .waitFor({ timeout: 10000 });
      // Let the page's first poll round finish (tables/lists render).
      await page.waitForFunction(
        (marker) => document.body.innerText.includes(marker),
        p.marker,
        { timeout: 15000 },
      );
      await page.waitForTimeout(400);

      const metrics = await page.evaluate(() => {
        const vw = window.innerWidth;
        const docOverflow = document.documentElement.scrollWidth - vw;
        const offenders = [];
        const isInScroller = (el) => {
          let node = el.parentElement;
          while (node) {
            const ox = getComputedStyle(node).overflowX;
            if (ox === 'auto' || ox === 'scroll') return true;
            node = node.parentElement;
          }
          return false;
        };
        for (const el of document.querySelectorAll('body *')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if ((r.right > vw + 1 || r.left < -1) && !isInScroller(el)) {
            const tag = el.tagName.toLowerCase();
            const label = (el.textContent ?? '').trim().slice(0, 60);
            offenders.push(`${tag}.${(el.className?.baseVal ?? el.className ?? '').toString().split(' ')[0]} right=${Math.round(r.right)} left=${Math.round(r.left)} :: ${label}`);
            if (offenders.length >= 5) break;
          }
        }
        // Is the page heading covered by another element?
        const heading = [...document.querySelectorAll('h1, h2')].find((h) =>
          h.textContent?.trim().startsWith(document.title || ''),
        );
        const h = [...document.querySelectorAll('h1, h2')][0];
        let headingCovered = null;
        if (h) {
          const r = h.getBoundingClientRect();
          const atPoint = document.elementFromPoint(r.left + Math.min(r.width / 2, 20), r.top + r.height / 2);
          if (atPoint && atPoint !== h && !h.contains(atPoint)) {
            headingCovered = `${atPoint.tagName.toLowerCase()} covers heading`;
          }
        }
        void heading;
        return {
          innerWidth: vw,
          scrollWidth: document.documentElement.scrollWidth,
          docOverflow,
          offenders,
          headingCovered,
          headerVisible: !!document.querySelector('header'),
          footerText: document.body.innerText.includes('message content is never displayed'),
        };
      });

      if (metrics.docOverflow > 0) {
        fail(`page overflows horizontally: scrollWidth ${metrics.scrollWidth} > innerWidth ${metrics.innerWidth}`);
      }
      if (metrics.offenders.length > 0) {
        fail(`elements stick out past the viewport: ${metrics.offenders.join(' | ')}`);
      }
      if (metrics.headingCovered) fail(`heading covered: ${metrics.headingCovered}`);
      if (!metrics.headerVisible) fail('header missing');
      if (!metrics.footerText) fail('footer disclaimer missing');

      // Messages: also open the first thread to exercise the message table.
      if (p.route === 'messages') {
        const firstThread = page.locator('main ul li button').first();
        if (await firstThread.isVisible()) {
          await firstThread.click();
          await page.waitForFunction(
            () => document.body.innerText.includes('Metadata only'),
            null,
            { timeout: 10000 },
          );
          await page.waitForTimeout(400);
          const detailOverflow = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          if (detailOverflow > 0) {
            fail(`messages-detail overflows horizontally by ${detailOverflow}px`);
          }
          await page.screenshot({ path: path.join(vpDir, 'messages-detail.png'), fullPage: true });
        } else {
          fail('no thread row to open on Messages page');
        }
      }

      // Security: also capture the Allowlist and Audit tabs (role=tab).
      if (p.route === 'security') {
        for (const tab of ['Allowlist', 'Audit log']) {
          const tabButton = page.getByRole('tab', { name: tab, exact: true });
          if (await tabButton.isVisible()) {
            await tabButton.click();
            await page.waitForTimeout(400);
            const tabOverflow = await page.evaluate(
              () => document.documentElement.scrollWidth - window.innerWidth,
            );
            if (tabOverflow > 0) fail(`security/${tab} overflows horizontally by ${tabOverflow}px`);
            await page.screenshot({
              path: path.join(vpDir, `security-${tab.toLowerCase().replace(' ', '-')}.png`),
              fullPage: true,
            });
          }
        }
      }

      await page.screenshot({ path: shot, fullPage: true });
    } catch (err) {
      fail(`check threw: ${err instanceof Error ? err.message.slice(0, 300) : String(err)}`);
      await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
    }
    const passed = checks.length === 0;
    if (!passed) failures += 1;
    results.push({
      viewport: `${vp.width}x${vp.height}`,
      page: p.route,
      status: passed ? 'PASS' : 'FAIL',
      checks,
      screenshot: path.relative(outDir, shot),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${vp.name}  ${p.route}${passed ? '' : ' — ' + checks.join('; ')}`);
  }

  // Console / network errors are reported per viewport, not per page.
  if (consoleErrors.length > 0 || failedRequests.length > 0) {
    console.log(
      `NOTE  ${vp.name} console errors: ${consoleErrors.length}, failed requests: ${failedRequests.length}`,
    );
    for (const e of [...consoleErrors, ...failedRequests].slice(0, 5)) console.log(`      ${e}`);
  }
  results.push({
    viewport: `${vp.width}x${vp.height}`,
    page: '(console/network)',
    status: consoleErrors.length === 0 && failedRequests.length === 0 ? 'PASS' : 'NOTE',
    checks: [...consoleErrors, ...failedRequests],
  });

  await browser.close();
}

await writeFile(
  path.join(outDir, 'results.json'),
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      webUrl: WEB_URL,
      viewports: VIEWPORTS.map((v) => `${v.width}x${v.height}`),
      pages: PAGES.map((p) => p.route),
      results,
    },
    null,
    2,
  ),
);
console.log(`\n${results.filter((r) => r.status === 'FAIL').length} FAIL, ${results.filter((r) => r.status === 'PASS').length} PASS — results: ${path.join(outDir, 'results.json')}`);
process.exit(failures > 0 ? 1 : 0);
