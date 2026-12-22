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
    setupFiles: ['./src/test/setup.ts'],
  },
});
