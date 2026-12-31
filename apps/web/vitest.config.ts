import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // Same source alias as vite.config.ts: web tests must run from a
      // clean checkout without a pre-built packages/shared/dist.
      '@kanso-relay/shared': path.resolve(__dirname, '../../packages/shared/src/index.ts'),
    },
  },
  test: {
    // Process CSS so tests can assert on the real token file via ?raw
    // imports (e.g. dropdown stacking vs the modal layer).
    css: true,
    environment: 'jsdom',
    globals: true,
    // asyncUtilTimeout is 5s (src/test/setup.ts) for slow CI
    // runners; the default 5s test timeout would kill a test
    // while its findBy/waitFor is still legitimately waiting.
    testTimeout: 15000,
    // CI runners have few cores and the full-workspace suites are
    // CPU-heavy: at default parallelism (one worker per core)
    // they starve each other and findBy waits blow past even a
    // 20s asyncUtilTimeout (visual-remediation deep-link, PR #85,
    // #94 and #126 CI run 52884947179; the same file passes in
    // ~0.5s locally). Cap CI workers so each test gets real CPU;
    // local runs keep full parallelism.
    ...(process.env.CI ? { maxWorkers: 2 } : {}),
    setupFiles: ['./src/test/setup.ts'],
    // Real-browser suites (*.browser.test.ts) build a harness and
    // drive headless Chrome; running them in parallel with the
    // jsdom suite starves both and flakes timing-sensitive tests.
    // They run serialized via `pnpm test:browser`
    // (vitest.browser.config.ts), which CI executes as its own
    // step, so the layout check still gates every PR.
    exclude: [...configDefaults.exclude, '**/*.browser.test.ts'],
  },
});
