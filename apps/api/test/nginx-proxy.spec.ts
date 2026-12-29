/**
 * Trial nginx proxy coverage (unit-level, no database).
 *
 * The trial host reaches the API only through apps/web/nginx.trial.conf:
 * any API path prefix without a `location` block falls through to the
 * static dashboard (`location /` + try_files), so the endpoint is
 * unreachable from outside even though the API serves it. M7 shipped
 * `/assets` without a proxy block; this test pins every current API
 * prefix to a proxy location so the next controller cannot repeat it.
 *
 * `/assets` additionally needs `client_max_body_size` at or above
 * ASSET_LIMITS.maxChunkBytes: nginx's 1m default would reject chunk
 * uploads larger than 1 MiB with 413 before they reach the API.
 *
 * `/assets` is also Vite's default bundle directory. The dashboard
 * build must therefore emit bundles under `/dashboard-assets`, or
 * nginx would proxy its JavaScript/CSS to the M7 API and the page
 * would load without an application.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ASSET_LIMITS } from '@kanso-relay/shared';

const conf = readFileSync(
  join(__dirname, '..', '..', 'web', 'nginx.trial.conf'),
  'utf8',
);
const viteConfig = readFileSync(
  join(__dirname, '..', '..', 'web', 'vite.config.ts'),
  'utf8',
);

/** Body of `location [=] <path> { ... }`, or undefined when absent. */
function locationBody(path: string): string | undefined {
  const match = conf.match(
    new RegExp(
      `location\\s+(?:=\\s+)?${path.replace('/', '\\/')}\\s*\\{([^}]*)\\}`,
    ),
  );
  return match?.[1];
}

function parseNginxSize(value: string): number {
  const match = value.match(/^(\d+)([kmg]?)$/i);
  if (!match) throw new Error(`unparseable nginx size: ${value}`);
  const multiplier = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[
    match[2].toLowerCase() as '' | 'k' | 'm' | 'g'
  ];
  return Number(match[1]) * multiplier;
}

describe('trial nginx proxy (apps/web/nginx.trial.conf)', () => {
  it.each([
    '/health',
    '/mcp',
    '/admin',
    '/queue',
    '/threads',
    '/messages',
    '/me',
    '/assets',
    '/viewer',
    // S1 delivery: daemon admission/evidence + operator
    // provisioning/route/holds. Missing any of these makes the
    // trial host SPA-fallback the call instead of reaching the API.
    '/deliveries',
    '/delivery-nodes',
    '/delivery-registrations',
    '/delivery-routes',
    '/delivery-holds',
  ])('proxies %s to the api service', (path) => {
    const body = locationBody(path);
    expect(body).toBeDefined();
    expect(body).toContain('proxy_pass http://api:3000;');
  });

  it('matches /me exactly so /messenger stays an SPA route', () => {
    // Prefix matching would swallow /messenger[/<threadId>] (the
    // canonical Messenger URL) into the API in both trial nginx and
    // the Vite dev proxy.
    expect(conf).toContain('location = /me {');
    expect(conf).not.toMatch(/location\s+\/me\s*\{/);
    expect(viteConfig).toContain("'^/me$': 'http://localhost:3000'");
    expect(viteConfig).not.toContain("'/me':");
  });

  it('keeps Vite bundles outside the /assets API namespace', () => {
    expect(viteConfig).toContain("assetsDir: 'dashboard-assets'");
    const body = locationBody('/dashboard-assets/');
    expect(body).toBeDefined();
    expect(body).toContain('root /usr/share/nginx/html;');
    expect(body).toContain('try_files $uri =404;');
    expect(body).not.toContain('proxy_pass');
  });

  it('CSP allows blob: previews (grant-checked object URLs)', () => {
    // Attachment previews fetch content with the auth header and
    // render it via URL.createObjectURL. img-src without blob:
    // silently breaks inline images (M8.6 trial, 2026-12-18) while
    // text previews keep working; media/frame-src cover the modal
    // video/audio/PDF viewer.
    const csp = conf.match(/Content-Security-Policy "([^"]+)"/)?.[1];
    expect(csp).toBeDefined();
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).toContain("media-src 'self' blob:");
    expect(csp).toContain('frame-src blob:');
    expect(csp).not.toContain('img-src *');
  });

  it('allows /assets chunk bodies up to the API chunk cap', () => {
    const body = locationBody('/assets');
    const size = body?.match(/client_max_body_size\s+(\S+);/)?.[1];
    expect(size).toBeDefined();
    expect(parseNginxSize(size as string)).toBeGreaterThanOrEqual(
      ASSET_LIMITS.maxChunkBytes,
    );
  });
});
