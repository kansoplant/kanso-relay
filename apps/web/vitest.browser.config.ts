import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Real-browser suites only (*.browser.test.ts): each builds a Vite
// harness and drives headless Chrome over CDP, so they are heavy
// and must not share the machine with the parallel jsdom suite
// (vitest.config.ts excludes them). Run via `pnpm test:browser`;
// CI runs that as a separate serialized step after unit tests.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@kanso-relay/shared': path.resolve(
        __dirname, '../../packages/shared/src/index.ts',
      ),
    },
  },
  test: {
    include: ['src/**/*.browser.test.ts'],
    environment: 'node',
    globals: true,
    // Serialized: one file, one worker, no concurrent tests — the
    // suite owns the CPU while Chrome lays out.
    fileParallelism: false,
    maxWorkers: 1,
    sequence: { concurrent: false },
    // beforeAll builds the harness (180s budget in the suite);
    // keep the default test timeout above the per-case budgets.
    testTimeout: 120000,
    hookTimeout: 180000,
  },
});
