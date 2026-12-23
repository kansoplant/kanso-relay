import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    // `/assets` is the M7 Relay API namespace and is proxied to NestJS
    // by trial nginx. Keep Vite's generated dashboard bundles in a
    // separate static namespace so they are not sent to the API.
    assetsDir: 'dashboard-assets',
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // `@kanso-relay/shared` ships a CommonJS dist (`export *` via
      // `__exportStar`). Vite dev pre-bundles it fine, but the Rollup
      // production build cannot statically resolve named *value* exports
      // (e.g. DEFAULT_PAGE_LIMIT) from that CJS output, so the build
      // fails with "is not exported by .../dist/index.js". Alias the
      // package to its TypeScript source for the web bundle instead.
      // Type-checking resolves the same source via `paths` in
      // tsconfig.json, so neither needs a pre-built shared dist.
      // (M4 integration fix: the failure only surfaced once App.tsx
      // actually imported the client — B's worktree build passed
      // because its placeholder App never bundled api.ts.)
      '@kanso-relay/shared': path.resolve(__dirname, '../../packages/shared/src/index.ts'),
    },
  },
  server: {
    port: 5173,
    // Dev proxy: the dashboard calls the API on the same origin;
    // Vite forwards API paths to the NestJS API so no CORS is needed
    // in dev. In production set VITE_API_URL to the relay host instead.
    proxy: {
      '/health': 'http://localhost:3000',
      // Regex key = exact match; a plain '/me' prefix key would also
      // proxy the SPA route /messenger[/<threadId>] to the API.
      '^/me$': 'http://localhost:3000',
      '/admin': 'http://localhost:3000',
      '/threads': 'http://localhost:3000',
      '/messages': 'http://localhost:3000',
      '/queue': 'http://localhost:3000',
      '/assets': 'http://localhost:3000',
      '/viewer': 'http://localhost:3000',
      '/identity': 'http://localhost:3000',
      '/api': 'http://localhost:3000',
      '/human': 'http://localhost:3000',
    },
  },
});
