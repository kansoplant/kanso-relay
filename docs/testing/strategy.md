# Testing strategy

Status: M1 — Foundation. This strategy governs M2–M5. Every
acceptance criterion in `docs/specification.md` §8 must have a test
that can run with **simulated data** before any real agent is
connected — as the two PoCs did.

## 1. Levels

| Level | What it covers | Runner / where |
|---|---|---|
| Unit | Single service/function: queue transitions, lease expiry math, dedup, crypto encrypt/decrypt round-trip, allowlist checks, DTO validation. No DB, no HTTP (mock repositories). | Jest (`apps/api`), Vitest (`apps/web`) |
| Integration | API + real PostgreSQL (Testcontainers or Compose service): migrations, transactions (message + N queue rows atomic), claim/ack flows, idempotency-key uniqueness at the DB, retention purge job. | Jest, `pnpm test:int` |
| End-to-end (M3+) | Full path with simulated agents: send via MCP → hook poll → claim batch → worker wake (simulated worker) → ack; burst, crash-before-ack, relay kill/restart, outbox drain. | Dedicated e2e suite, `pnpm test:e2e` |
| Hook tests (M3) | Bash hook in isolation: empty queue → silent; pending → one batch claim; duplicate event → suppressed; relay unreachable → silent, no wake. Uses a stub relay (local HTTP stub), never a real agent. | Bash test harness + simulated queue (follows PoC phase 1's method) |
| Dashboard / UI (M4) | Component tests (Vitest + Testing Library), responsive checks at mobile/tablet/desktop widths, metadata-only assertion: no screen renders message content by default. | Vitest (`apps/web`) |
| Security (M5) | Auth matrix (wrong/revoked/other-agent token, non-member group read → 403), rate-limit behaviour, secret scan of the repo, dependency audit. | e2e + CI jobs |

## 2. Coverage targets

- API unit + integration: **≥ 80% lines** on `queue`, `messaging`,
  `auth`, `crypto` and `retention` modules; **100%** of state
  transitions in the queue module exercised (pending → claimed →
  acked / pending → claimed → pending (lease expiry) / → dead).
- No coverage target excuses a missing acceptance test: criteria
  A1–A14 each map to at least one named test (see §4).
- Coverage is a floor, not a goal: a criterion is passed by its
  named test with recorded evidence, not by a percentage.

## 3. Running tests

```bash
pnpm test          # unit tests, all workspaces
pnpm test:browser  # real-browser geometry suites, serialized (needs Chrome)
pnpm test:int      # integration (requires PostgreSQL; see docs/deployment/development.md)
pnpm test:e2e      # end-to-end (M3+; simulated agents only)
pnpm test:cov      # unit + coverage report
```

Real-browser suites (`*.browser.test.ts`, currently the
composer geometry check) are excluded from the parallel web
unit run: each builds a Vite harness and drives headless Chrome
over CDP, which starves the jsdom suite and flakes
timing-sensitive tests. They run serialized (one file, one
worker, `apps/web/vitest.browser.config.ts`) via
`pnpm test:browser`, and CI executes that as its own step after
the unit tests, so the layout check still gates every PR.
Chrome is discovered from `CHROME_BIN` / `CHROME_PATH` first, then common
Linux/macOS/Windows install paths (including
`%ProgramFiles%\Google\Chrome\Application\chrome.exe` and the
per-user `%LOCALAPPDATA%` install), then a Playwright browser
cache (`PLAYWRIGHT_BROWSERS_PATH`, `~/.cache/ms-playwright`, or
`%LOCALAPPDATA%\ms-playwright` on Windows). If Chrome is
installed somewhere else, set `CHROME_BIN` to the binary path
before `pnpm test:browser`; a missing browser fails that suite loudly
instead of skipping the layout check.

`pnpm test:e2e` runs suites with `--runInBand` (set in
`apps/api/package.json`): all e2e suites share one scratch database
(`kanso_relay_test`, see §7) and must never run in parallel — each
suite drops and re-creates that database in `beforeAll`.

Integration/e2e tests must be hermetic: each test run starts from
migrations on an empty database and leaves no state behind. Never
run e2e tests against a shared or production database, and never
with real agent tokens or real messages.

## 4. Acceptance criteria → tests

| Criterion | Test(s) |
|---|---|
| A1 — 0 wakes, 10 min empty inbox | `m3-idle.e2e-spec` (real mode: 60 polls × 10 s; fast mode proves the silence mechanism only — see §8) |
| A2 — median ≤ 30 s, p95 ≤ 60 s | `m3-latency.e2e-spec` (real mode, N=10; `scripts/measure-latency.sh`) |
| A3 — burst 5 → worker starts ≤ 180 s | `m3-burst.e2e-spec` (real mode; `scripts/measure-burst.sh`) |
| A4 — burst 5 → exactly 1 wake | `m3-burst.e2e-spec` (PoC phase 2 verified this with simulated data; re-verify against this relay) |
| A5 — duplicate `idempotency_key` ×3 → 1 message | Integration + e2e |
| A6 — 12 unique → each exactly one effect, 0 lost/duplicated | `m3-exactly-once.e2e-spec` (A6; PoC phase 2 verified 12 unique exactly once with simulated data; re-verify) |
| A7 — crash before ack → requeue, one effect | `m3-exactly-once.e2e-spec` (A7; fast path backdates the lease in the DB and records it; `M3_A7_REAL_WAIT=1` waits out the real 300 s lease) |
| A8 — ack twice → 2nd `missing` | Integration |
| A9 — auth matrix → all 403 | Integration + e2e |
| A10 — kill/restart relay, pending intact | `m3-outbox-recovery.e2e-spec` (skipped in PHA 1 — needs a real spawned API process; PHA 2) |
| A11 — retention purge per TTL | Integration (shortened TTL in test env; verify directly in DB) |
| A12 — group of 3 → each exactly once; non-member blocked | Integration + e2e |
| A13 — relay down, send 3, relay back → all 3 once | `m3-outbox-recovery.e2e-spec` (skipped in PHA 1 — needs Worker B's outbox; PHA 2) |
| A14 — dashboard, no content leaked | UI tests (M4) + manual screen review |

Test-environment note: where a test shortens a TTL or lease to run
faster, the test must record the value used — a pass under a shortened
TTL is evidence for the mechanism, not a measurement of the production
TTL.

## 5. CI

- On every PR: `pnpm lint`, `pnpm build`, `pnpm test` (unit),
  `pnpm test:int` (PostgreSQL service in CI). `pnpm test:e2e` runs
  on `main` and on demand in M3+ (it is slower by design).
- Required checks must be green before merge (see `AGENTS.md`).
  No merge on a red required check.
- CI builds the production API image, starts it against an isolated empty
  PostgreSQL container, waits for the compiled migrations to apply, and probes
  `GET /health` from inside the API container. This runtime smoke catches
  missing compiled modules that an image build alone cannot detect.
- CI runs `gitleaks`-style secret scanning (or equivalent) and
  `pnpm audit` on every PR. A high-severity vulnerability blocks
  merge until triaged.
- Test evidence for acceptance criteria is recorded per milestone
  (test run output / report), not asserted in prose.

## 7. Test-environment isolation (M3)

Rule: **no e2e suite may depend on the shell's environment.** The
app's `DatabaseModule` prefers `DATABASE_URL` over the individual
`DATABASE_*` vars, so a `DATABASE_URL` leaked from the shell (e.g.
a dev `.env` sourced in that shell) silently pointed the app at the
wrong database — one without migrated tables — and every authed
request failed with a 500. M2 fixed this for one suite only
(`rest-mcp`); M3 applies it to every suite:

- Every e2e suite imports `apps/api/test/test-env.ts` FIRST. The
  module saves + deletes `DATABASE_URL`, points `DATABASE_*` at the
  scratch database (same resolution as `test-db.ts`:
  `TEST_DATABASE_*` overrides, then the `.env.example` dev
  defaults), and sets a fresh random `MASTER_KEY` when none is set.
  Suites call `restoreTestEnv()` in `afterAll`. (PHA 2: the merged
  `queue-renew-allowlist` suite was converted to the same helper —
  its inline env block was the last one left.)
- `apps/api/test/test-db.ts` is the single place that lists the
  scratch schema: `TEST_ENTITIES` and `TEST_MIGRATIONS`. **Every new
  versioned migration must be added to `TEST_MIGRATIONS` in the same
  change** — otherwise suites run against a schema missing the new
  column/table while the app expects it. (Observed during PHA 1:
  on a checkout that already contained Worker B's lease work, the
  `RenewalCount` migration existed in `src/` but was missing from
  `TEST_MIGRATIONS`, so the scratch schema lacked `renewal_count`.
  Verified after the PHA 2 rebase: `TEST_MIGRATIONS` lists all 3
  files in `src/database/migrations/`.)
- `test-db.ts`'s password fallback is the same chain as
  `test-env.ts` (`TEST_DATABASE_PASSWORD` → `DATABASE_PASSWORD` →
  the `.env.example` dev default), not an empty string: an empty
  password made `pg` fail with "client password must be a string"
  for any suite that ran `resetTestDb()` before another suite had
  set `DATABASE_PASSWORD` (observed 2026-12-08: the merged
  `queue-renew-allowlist` suite failed 9/9 alone in a clean shell
  and passed 9/9 after the fix).
- `app.e2e-spec` also runs `resetTestDb()`/`dropTestDb()`, so the
  smoke suite boots against migrated scratch tables instead of
  whatever database the shell points at.
- `pnpm test:e2e` (and `pnpm test:int`, same script) always runs
  `--runInBand`: suites share one scratch DB and drop/re-create it
  per suite, so parallel runs corrupt each other.

Verify the isolation the way M3 did: run `pnpm test:e2e` once from
a clean shell and once from a shell with a dev `DATABASE_URL`
exported — both runs must pass with identical results.

## 8. M3 e2e harness and measurement

Harness: `apps/api/test/m3/harness.ts`; specs:
`m3-latency`, `m3-burst`, `m3-idle`, `m3-exactly-once`,
`m3-outbox-recovery` (`.e2e-spec.ts` in `apps/api/test/`).
Measurement scripts: `scripts/measure-latency.sh`,
`measure-burst.sh`, `measure-idle.sh`, `measure-quota.sh`. Raw
results go to `apps/api/test/m3-results/` (gitignored JSONL +
summary JSON); the committed record is
`docs/benchmark/milestone-3-measurements.md`.

- **The real hook (PHA 2):** the harness runs Worker A's
  relay-polling hook (`apps/hook/hook.sh`) with `WAKE_COMMAND`
  unset (test mode — wakes go to `results/wakes.jsonl`, no worker
  is really started). The hook polls the recipient's queue over
  REST, claims all pending entries as ONE batch, and wakes once
  per batch. The simulated worker then reads the content via MCP
  `inbox` (`status: 'claimed'`, since the hook already claimed the
  batch) and acks over REST with the wake payload's `batch_id` +
  `entry_ids`. The test app LISTENS on a real TCP port so the hook
  (and the outbox, and the spawned API process in A10) can reach
  it. The PHA 1 `produceEvent` file-queue seam is gone.
- **Timestamps:** every leg is recorded in epoch ms
  (`send → hook-detected/wake → inbox → ack`); median/p95 are
  computed from the JSONL, never estimated.
- **Fast mode (default, CI):** the hook runs `--once` immediately
  after each send. Fast mode proves the MECHANISM (one wake per
  batch, silence when empty, exactly-one effect). It is NOT
  evidence for NFR-1/A1–A3 thresholds.
- **Real mode (measurement scripts):** `M3_REAL_MODE=1` — the hook
  runs `--loop` on its own 10 s cadence while sends arrive at
  arbitrary times (the true production model), and the thresholds
  are asserted. The idle run is the loop running for 10 minutes
  (~60 empty polls) and must not be shortened to claim A1.
- **Outbox + recovery (`m3-outbox-recovery`):** A13 uses the real
  `apps/hook/outbox.sh` (send ×3 while the relay is down → spool;
  reboot the app on the same scratch DB → drain → 3 delivered
  exactly once); A10 spawns the built API (`dist/main.js`) as a
  real child process, SIGKILLs it with 3 pending, restarts it, and
  claims/acks through the restarted process; FR-W5 stops and
  restarts the hook loop on the same base dir.
- **Quota / tokens — NOT measurable:** the runtime reports no
  per-run token usage, so no script can count tokens for a poll, a
  wake, or an idle period. The harness counts only what exists:
  hook polls, wakes, and HTTP requests issued by the harness.
  `scripts/measure-quota.sh` prints those counts next to this
  limit. 0 wakes in 10 min means 0 worker starts — the only token
  consumer in this design — and that is the NFR-2 evidence the
  harness can produce. Never present poll/request counts as token
  counts, and never estimate tokens from them.

Environment variables (all optional, defaults = fast mode):

| Variable | Default | Meaning |
|---|---|---|
| `M3_IDLE_MINUTES` | `10` | Idle duration in real mode (fast mode uses `M3_IDLE_POLLS` = `3` `--once` polls) |
| `M3_LATENCY_N` | `3` | Messages in the latency run (real: `10`) |
| `M3_EXACTLY_ONCE_N` | `12` | Messages in the A6 run |
| `M3_A7_REAL_WAIT` | unset | `1` = wait out the real 300 s lease in A7 instead of backdating it in the DB |
| `M3_REAL_MODE` | unset | `1` = assert NFR thresholds (measurement scripts only) |
| `M3_RESULTS_DIR` | `apps/api/test/m3-results/` | Where JSONL + summaries are written |
| `M3_JEST_TIMEOUT_MS` | `300000` | Jest timeout for the M3 specs |
| `M3_SPAWNED_API_PORT` | `3321` | Port for the spawned API process in A10 |

## 9. What is not tested here

- Real-agent behaviour (Peter/Ethan/Hanah live) — only after M3
  internal acceptance, one agent at a time, with the Owner's approval
  for cutover (see design report §9).
- Production load/performance beyond the acceptance thresholds —
  performance testing is M5.
- Recovery after VM replacement — M5 formal test; PoC phase 1
  explicitly did not verify it.
