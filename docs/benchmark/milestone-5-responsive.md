# Responsive Check — Milestone 5 Follow-up: Dashboard in a Real Browser

Status: **complete — all 25 viewport × page checks PASS on the real
dashboard / real API / real PostgreSQL, after fixing one real bug
found by the check.**

- Branch: `followup/m5-responsive`, from `main` at `f3de1eb` (M5 done,
  MVP not yet accepted).
- Time: 2026-12-08 ~04:40–04:55 UTC (11:40–11:55 Asia/Ho_Chi_Minh, +07),
  final clean run 04:54–04:55.
- Machine: Linux, pnpm 9.15.4, node v24.22.1.
- PostgreSQL: **16.16** (real, local, `Ubuntu 16.16-0ubuntu0.24.04.1`).
  Scratch DB `kanso_relay_responsive` (created for the run, dropped
  afterwards); dev DB never touched.
- Browser: Playwright 1.65.2 + Chrome for Testing 159.0.8154.6
  (headless shell), launched with `--no-sandbox` (the check runs as
  root on this VM).
- Evidence: `docs/benchmark/responsive/` — one full-page screenshot
  per viewport × page (40 PNGs: 5 pages + messages-detail + 2 extra
  Security tabs per viewport) plus machine-readable
  `docs/benchmark/responsive/results.json`.
- Scope: this item only. M-1/M-2 untouched, no wake-mechanism change,
  no production deployment, no GitHub push.

## 0. Method

The driver `scripts/responsive-run.sh` boots the real stack and runs
the real-browser check; the check itself is
`scripts/responsive-check.mjs` (Playwright):

1. Build API + web (`VITE_API_URL=http://localhost:3101`, so the
   `vite preview` build talks to the API directly; preview has no dev
   proxy — the API runs with `CORS_ORIGINS=http://localhost:4173`).
2. Drop/create scratch DB `kanso_relay_responsive`, run the real
   versioned migrations (Init + Allowlist + RenewalCount).
3. Bootstrap one admin agent (`muse-hanah`, scope `admin`) via SQL —
   there is no REST bootstrap endpoint — then seed the bulk data via
   REST only (see §1), including 5 extra admin agents
   (`sim-admin-01` … `sim-admin-05`), one per viewport, so each
   viewport logs in with its own admin token and its own 60 req/min
   bucket. The tokens live in `~/.cache/kanso-relay-responsive/token/`
   (mode 600) and are never printed or committed.
4. Start the API on port 3101 (real `dist/main.js`) and `vite preview`
   on port 4173; wait for both to answer.
5. For each viewport, open a fresh Chromium context, log in through
   the real login form with the admin token, visit Overview, Messages
   (+ open the first thread → messages-detail), Queues, Connections
   and Security (Tokens + Allowlist + Audit log tabs), and check:
   - no page-level horizontal overflow
     (`document.documentElement.scrollWidth <= innerWidth`);
   - no element sticking out past the viewport edge, unless it lives
     inside an intentional horizontal scroller (`overflow-x:
     auto/scroll`, e.g. the dashboard's wide tables);
   - header, nav/menu button, page heading and footer disclaimer
     present; the page heading not covered by another element;
   - no console errors and no failed requests while loading.
6. Tear down: stop both servers, drop the scratch DB.

Re-run: `bash scripts/responsive-run.sh` (see §5 for the Playwright
install caveat). To re-run only the browser part against an already
running stack: `WEB_URL=… ADMIN_TOKEN=… node
scripts/responsive-check.mjs --out docs/benchmark/responsive`.

## 1. Seed data (simulated, operational scale)

`scripts/responsive-seed.mjs` (`API_URL` + `ADMIN_TOKEN` env):

- 10 simulated agents `sim-agent-01` … `sim-agent-10` (via
  `POST /admin/agents` + token issue each).
- 20 threads: 14 DMs + 6 groups (3–5 members), created with the
  member agents' own tokens.
- 120 simulated messages (`SIMULATED responsive-check message NNN …
  ` prefix, random idempotency keys), round-robin across threads and
  senders so every agent stays far below the 60 req/min limit.
- Observed after seeding: `GET /health` → `queueDepth: 186`
  (120 messages → 186 queue entries: group messages fan out to
  several recipients), 16 agents total (10 sim + 5 viewport admins +
  bootstrap admin), 0 claimed. Step 5b then moves one pending entry
  to dead-letter, so the check runs with pending 185 + dead-letter 1.
- No real agent data, no real message content anywhere in the run.

## 2. Results — final run (after the fix in §3)

| Viewport | Overview | Messages | Queues | Connections | Security | Console / network |
|---|---|---|---|---|---|---|
| Desktop 1440×900 | PASS | PASS | PASS | PASS | PASS | PASS (0 errors) |
| Laptop 1280×800 | PASS | PASS | PASS | PASS | PASS | PASS (0 errors) |
| Tablet 834×1112 | PASS | PASS | PASS | PASS | PASS | PASS (0 errors) |
| Mobile 390×844 | PASS | PASS | PASS | PASS | PASS | PASS (0 errors) |
| Mobile 360×740 | PASS | PASS | PASS | PASS | PASS | PASS (0 errors) |

**25/25 page checks PASS, 5/5 console/network checks PASS, 0 FAIL.**
Screenshots: `docs/benchmark/responsive/<viewport>/` — `overview.png`,
`messages.png`, `messages-detail.png`, `queues.png`,
`connections.png`, `security.png`, `security-allowlist.png`,
`security-audit-log.png` per viewport.

Spot-checked visually (not only by script): mobile 360 Overview
(single column, stats stacked, per-agent table wraps), Messages
detail (thread list + message metadata table, handles wrap),
Queues (3 stat cards fit in one row; dead-letter table shows one
row — sim-agent-02, 5 attempts — and scrolls inside its container;
see §3b), Audit log (filter form stacks; the wide table scrolls
horizontally inside its own container — by design, see §4).

## 3. Bug found by the check — Queues page request storm (FIXED)

The first full run failed **5/25: Queues on every viewport**, with 9
failed requests (HTTP 429) per viewport, and the Queues screenshot
showed `Could not load dead-letter — Rate limit exceeded: 60
requests per minute per agent`.

Root cause (real dashboard bug, not a harness artifact):
`QueuesPage.load` listed the data it sets (`depth`,
`deadLetter.length`) in its own `useCallback` dependency list, and
the polling `useEffect` depended on `load`. Every successful load
therefore recreated `load`, re-ran the effect, and immediately
fetched again — a self-triggering loop. A live-browser probe
(`GET /admin/queues*` counted for 15 s on the Queues page) measured
it before the fix:

- **Before: 36× `GET /admin/queues` + 35× `GET
  /admin/queues/dead-letter` in 15 s** (~4.7 req/s), burning the
  admin's whole 60 req/min budget in seconds; the page then 429'd
  its own dead-letter load. The storm is self-throttling (a failed
  load does not retrigger), so it fires in bursts separated by the
  12 s poll ticks — which is why only a handful of 429s were visible
  per viewport even though the budget was exhausted.
- **After: 3× `GET /admin/queues` + 2× `GET
  /admin/queues/dead-letter` in 15 s** (mount + one 12 s tick), zero
  429s.

Fix (`apps/web/src/pages/QueuesPage.tsx`): `load` now depends only
on `[api, deadOffset]`; the "has this section ever loaded" flags the
error branch needs are kept in refs (`depthLoadedRef`,
`deadLoadedRef`) instead of reading `depth`/`deadLetter.length`.
No behaviour change besides the polling cadence: mount + one fetch
per 12 s tick, as specified.

Regression test (`apps/web/src/pages/QueuesPage.test.tsx`, fake
timers): with `pollIntervalMs={1000}`, mount + 2500 ms produces
exactly 3 `getQueueDepth` / 3 `listDeadLetter` calls. The pre-fix
code fires dozens in the same window, so the test fails on it.

The other pages were audited for the same pattern (Overview uses the
ref-based `usePoll`; Messages, Connections, Tokens, Allowlist and
Audit log depend only on stable values or intentional inputs) — only
Queues had the loop.

A second failure in the first run was a **check-script bug, not a
dashboard bug**: the Queues marker was `'Pending'`, but the stat
label is uppercased by CSS, so `innerText` reads `'PENDING'` and the
case-sensitive wait never matched even though the page had rendered.
The marker is now `'Per agent'` (only rendered once the depth has
loaded). The Queues page itself rendered correctly in the first run
too (Pending 186 visible in the screenshot); the 429 dead-letter
error in that screenshot was the real storm above.

## 3b. Second bug found by the re-run — dead-letter table overflow at 360 px (FIXED)

Closing open item 2 (§6) — seeding one dead-letter row — exposed a
second real dashboard bug the empty state had hidden: at mobile 360
px the Queues page overflowed horizontally by 12 px
(`scrollWidth 372 > innerWidth 360`). The bare 4-column
dead-letter table (Recipient / Attempts / Last retry / Created)
has a min content width of ~360 px, wider than the 328 px content
box at that viewport, and it had no scroll wrapper.

Fix (`apps/web/src/pages/QueuesPage.tsx`): the table is now wrapped
in an `overflow-x-auto` container (`min-w-[520px]` on the table),
the same pattern as the Security audit-log table (§4) — the table
scrolls inside its container and the page itself never overflows.
Regression test (`QueuesPage.test.tsx`): the dead-letter table's
parent must have class `overflow-x-auto` when rows exist.

Re-run after the fix (2026-12-08, on the merged main): **30/30
PASS** (25 viewport × page + 5 console/network), 0 console errors,
0 failed requests. The mobile-360 Queues screenshot shows the
dead-letter table with one row (sim-agent-02, 5 attempts) and the
page does not overflow.

## 4. Notes / deliberate non-issues

- **Wide tables scroll inside their container on mobile.** The
  Security Audit log table (`min-w-[760px]` in an `overflow-x-auto`
  wrapper) and the Tokens table behave this way at 360 px: the page
  itself does not overflow; the table is horizontally scrollable.
  That matches the existing `SecurityPage.integration.test.tsx`
  expectation (scrollable tables at 360 px) and is accepted as
  designed, not filed as a defect.
- **Dead-letter table with rows — now exercised (re-run 2026-12-08,
  after the merge).** The driver (step 5b in
  `scripts/responsive-run.sh`) moves one seeded pending queue entry
  to `dead_letter` with `attempt_count=5` by direct SQL in the
  scratch DB — the same row shape the real 5-failed-claims path
  leaves (that path is covered by `queue.service.spec.ts` + e2e).
  The Queues screenshots now show the dead-letter table with one
  row (pending 185 + dead-letter 1); no overflow at any viewport.
  Open item 2 in §6 is closed by this re-run.
- **One admin token per viewport, not one shared token.** An
  intermediate driver run shared a single admin token across all
  five viewports and hit 2× HTTP 429 (on the last viewport's Queues
  poll tick): the seed alone spends 20 of that token's 60 tokens,
  and the check needs ~80 requests in ~30 s, so the shared bucket
  ran out of headroom. The seed now creates 5 viewport admin agents
  (`sim-admin-01` … `sim-admin-05`, `ADMIN_TOKENS_FILE`) and the
  check logs each viewport in with its own token (`ADMIN_TOKENS`,
  one per viewport in order); the final run has zero 429s.
- **Long text wraps, it does not clip.** Agent handles
  (`sim-agent-01`) and timestamps wrap to two lines in narrow table
  cells at 360 px; nothing is cut off or overlapped.

## 5. Playwright install caveat (reproducibility)

`pnpm add -D playwright` to `@kanso-relay/web` **fails on this VM**
with the known EPERM chown error when pnpm rewrites
`pnpm-lock.yaml` (`EPERM: operation not permitted, chown
'.../pnpm-lock.yaml.<tmp>'`), reproduced twice; `package.json` and
the lockfile are left unchanged (the command even exits 0). So
Playwright is **not** a repo devDependency yet, and the check script
resolves it in this order: `import('playwright')` (works once the
devDependency lands) → `$PLAYWRIGHT_MODULE` → the out-of-repo
install at `/tmp/kanso-relay-responsive-tools/node_modules/playwright`.

The out-of-repo install used here: `npm install playwright`
(1.65.2) in `/tmp/kanso-relay-responsive-tools`, then the browser
binaries. Note `npx playwright install chromium` itself failed
repeatedly on this VM (`Download failed: server closed connection`
from `cdn.playwright.dev`, at 60–80% of the 199 MB download); the
working path was `curl -L --retry 10 --retry-all-errors -C -` for
both zips, then unzipping into the Playwright cache layout
(`~/.cache/ms-playwright/chromium-1255/` and
`chromium_headless_shell-1255/`), verified with `unzip -t` and a
launch smoke test. Once `pnpm add -D playwright` works on a machine
where the lockfile write succeeds, `npx playwright install chromium`
is the normal path and this section can be retired.

## 6. Open items

1. **Playwright as a repo devDependency** — blocked by the pnpm
   lockfile EPERM above; retry on a machine where the lockfile write
   succeeds, or after the VM filesystem issue is fixed. Until then
   the check depends on the out-of-repo install (§5).
2. **Non-empty dead-letter visual check — CLOSED 2026-12-08
   (coordinator re-run after the merge).** The driver now seeds one
   dead-letter entry (step 5b, direct SQL in the scratch DB; see the
   note in §4) and the Queues screenshots show the table with one
   row at every viewport, including 360 px.
3. Nothing else is open from this item: no responsive layout defect
   remains in the five pages at the five tested viewports.

## 7. Verification of this branch

- `pnpm lint` — pass.
- `pnpm build` — pass (shared + api + web).
- `pnpm test` (unit) — shared 5/5, API 137/137, web 67/67 (66 before
  + 1 new regression test).
- `pnpm test:e2e` — 14 suites, 99/99 pass (real PostgreSQL).
- No secret in the diff (checked: no token, key, `.env`, or
  `~/.cache` path in any committed file; the admin token never
  leaves `~/.cache/kanso-relay-responsive/token/`, mode 600).
