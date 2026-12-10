import { vi } from 'vitest';

/** One mocked fetch response. */
export interface MockResponse {
  status: number;
  body: unknown;
}

export type FetchHandler = (url: string, init?: RequestInit) => MockResponse | null;

/**
 * Installs a `fetch` stub routed by a handler function. Returns the
 * `vi.fn` so tests can assert on calls (method, URL, body). Call in
 * `beforeEach`; restore the real fetch in `afterEach` with
 * `vi.restoreAllMocks()` / `vi.unstubAllGlobals()`.
 */
export function installFetchMock(handler: FetchHandler) {
  const fn = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const res = handler(url, init);
    if (!res) {
      return new Response(
        JSON.stringify({ error: { code: 'NOT_FOUND', message: `No mock for ${url}` } }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify(res.body), {
      status: res.status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fn as unknown as typeof fetch);
  return fn;
}

/** `GET /me` success body for an admin token. */
export function adminMe(overrides: Record<string, unknown> = {}) {
  return {
    agentId: '3f8a2c1e-0000-4000-8000-000000000001',
    handle: 'muse-hanah',
    displayName: 'Hanah — Chief Agent',
    scope: 'admin',
    status: 'active',
    ...overrides,
  };
}
