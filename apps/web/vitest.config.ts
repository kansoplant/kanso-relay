import { defineConfig } from 'vitest/config';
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
    setupFiles: ['./src/test/setup.ts'],
  },
});
