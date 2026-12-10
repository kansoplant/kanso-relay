/**
 * Test-environment isolation (M3, Worker C).
 *
 * THE PROBLEM (M2, see docs/benchmark/milestone-2.md): the app's
 * DatabaseModule prefers `DATABASE_URL` over the individual
 * `DATABASE_*` vars. A `DATABASE_URL` leaked from the shell running a
 * suite (e.g. a dev `.env` sourced in that shell, or an exported dev
 * URL) silently pointed the app at the wrong database — one without
 * migrated tables — and every authed request failed with a 500.
 * Worker C fixed this for `rest-mcp.e2e-spec` only, by deleting
 * `DATABASE_URL` in that suite. The other suites were still exposed.
 *
 * THE FIX: every e2e suite imports this module FIRST (before any
 * other import), so its side effects run before any suite code:
 *
 *   1. Save + delete `DATABASE_URL` — the app can no longer be
 *      redirected at a leaked URL; it falls back to `DATABASE_*`.
 *   2. Point `DATABASE_*` at the scratch database (same resolution
 *      as `test-db.ts`: `TEST_DATABASE_*` overrides, then the dev
 *      defaults from `.env.example`).
 *   3. Set a fresh random `MASTER_KEY` when none is set, so suites
 *      that boot the full AppModule never depend on a real key.
 *
 * Suites that need the saved value back call `restoreTestEnv()` in
 * `afterAll`. Importing this module is safe for suites that build
 * their own TypeORM DataSource from `testDbOptions()` (they never
 * read `DATABASE_URL`): the only effect is that `DATABASE_*` now
 * deterministically names the scratch DB.
 *
 * This module deliberately does NOT create the scratch database —
 * that is `resetTestDb()`'s job, per suite, in `beforeAll`.
 * Only simulated data is ever written here.
 */
import { randomBytes } from 'node:crypto';

const savedDatabaseUrl = process.env.DATABASE_URL;
delete process.env.DATABASE_URL;

process.env.DATABASE_HOST = process.env.TEST_DATABASE_HOST ?? 'localhost';
process.env.DATABASE_PORT = String(
  Number(process.env.TEST_DATABASE_PORT ?? 5432),
);
process.env.DATABASE_USER = process.env.TEST_DATABASE_USER ?? 'kanso_relay';
process.env.DATABASE_PASSWORD =
  process.env.TEST_DATABASE_PASSWORD ??
  process.env.DATABASE_PASSWORD ??
  'kanso_relay_dev_password';
process.env.DATABASE_NAME =
  process.env.TEST_DATABASE_NAME ?? 'kanso_relay_test';

if (!process.env.MASTER_KEY) {
  process.env.MASTER_KEY = randomBytes(32).toString('hex');
}

/**
 * Restore the shell's original `DATABASE_URL` (if any) after a suite
 * finishes, so later suites in the same process see the environment
 * they started with. Call from `afterAll`.
 */
export function restoreTestEnv(): void {
  if (savedDatabaseUrl !== undefined) {
    process.env.DATABASE_URL = savedDatabaseUrl;
  } else {
    delete process.env.DATABASE_URL;
  }
}
