import { describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  RelayApiClient,
  normalizeLimit,
} from './api';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function errorResponse(code: string, message: string, status: number): Response {
  return jsonResponse({ error: { code, message } }, status);
}

function makeClient(fetchImpl: ReturnType<typeof vi.fn>) {
  return new RelayApiClient({ baseUrl: '', fetchImpl: fetchImpl as unknown as typeof fetch });
}

describe('normalizeLimit', () => {
  it('defaults to 50, clamps above 100, floors below 1', () => {
    expect(normalizeLimit(undefined)).toBe(50);
    expect(normalizeLimit(500)).toBe(100);
    expect(normalizeLimit(0)).toBe(1);
    expect(normalizeLimit(25)).toBe(25);
  });
});

describe('RelayApiClient', () => {
  it('returns parsed data on success and sends the Bearer token', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(jsonResponse({ status: 'ok', version: '0.1.0' })),
    );
    const client = makeClient(fetchImpl);
    client.setToken('kr_test-token');
    const health = await client.getHealth();
    expect(health.status).toBe('ok');
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer kr_test-token');
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
  });

  it('sends no Authorization header without a token (health is public)', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(jsonResponse({ status: 'ok', version: '0.1.0' })),
    );
    const client = makeClient(fetchImpl);
    await client.getHealth();
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).get('Authorization')).toBeNull();
  });

  it('throws a typed ApiError with the server code/message on errors', async () => {
    const cases: Array<[number, string, string]> = [
      [401, 'UNAUTHORIZED', 'token expired'],
      [403, 'FORBIDDEN', 'not an admin'],
      [404, 'NOT_FOUND', 'no such thread'],
      [422, 'VALIDATION_ERROR', 'bad limit'],
      [409, 'DUPLICATE_REQUEST', 'handle exists'],
      [429, 'RATE_LIMITED', 'slow down'],
    ];
    for (const [status, code, message] of cases) {
      const fetchImpl = vi.fn(() =>
        Promise.resolve(errorResponse(code, message, status)),
      );
      const client = makeClient(fetchImpl);
      client.setToken('kr_x');
      await expect(client.getMe()).rejects.toMatchObject({
        code,
        status,
        message,
      } as Partial<ApiError>);
      try {
        await client.getMe();
      } catch (err) {
        expect(err).toBeInstanceOf(ApiError);
      }
    }
  });

  it('calls onUnauthorized on 401 and exposes isUnauthorized', async () => {
    const onUnauthorized = vi.fn();
    const fetchImpl = vi.fn(() =>
      Promise.resolve(errorResponse('UNAUTHORIZED', 'expired', 401)),
    );
    const client = new RelayApiClient({
      baseUrl: '',
      onUnauthorized,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    client.setToken('kr_old');
    let caught: unknown;
    try {
      await client.getMe();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).isUnauthorized).toBe(true);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('withoutBearerAuth: no token sent, 401 does not fire onUnauthorized', async () => {
    const onUnauthorized = vi.fn();
    const fetchImpl = vi.fn(() =>
      Promise.resolve(errorResponse('UNAUTHORIZED', 'no cookie session', 401)),
    );
    const client = new RelayApiClient({
      baseUrl: 'https://relay.example.test', onUnauthorized,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    client.setToken('kv_viewer');
    await expect(
      client.withoutBearerAuth().request('/identity/threads/t1/viewers', { credentials: 'include' }),
    ).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).not.toHaveBeenCalled();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://relay.example.test/identity/threads/t1/viewers');
    expect(new Headers(init.headers).get('Authorization')).toBeNull();
    expect(client.hasToken).toBe(true); // source client untouched
  });

  it('maps a 429 to RATE_LIMITED with isRateLimited', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(errorResponse('RATE_LIMITED', 'slow down', 429)),
    );
    const client = makeClient(fetchImpl);
    client.setToken('kr_x');
    await expect(client.listThreads()).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
    } as Partial<ApiError>);
    try {
      await client.listThreads();
    } catch (err) {
      expect((err as ApiError).isRateLimited).toBe(true);
    }
  });

  it('turns a fetch failure into NETWORK_ERROR (status 0)', async () => {
    const fetchImpl = vi.fn(() => Promise.reject(new Error('connection refused')));
    const client = makeClient(fetchImpl);
    await expect(client.getHealth()).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      status: 0,
    } as Partial<ApiError>);
  });

  it('clamps limit above 100 in list queries', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(jsonResponse({ data: [], total: 0, limit: 100, offset: 0 })),
    );
    const client = makeClient(fetchImpl);
    client.setToken('kr_x');
    await client.listThreads({ limit: 500, offset: 0 });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('limit=100');
    expect(url).toContain('offset=0');
  });

  it('passes kind/status filters through as query params', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(jsonResponse({ data: [], total: 0, limit: 50, offset: 0 })),
    );
    const client = makeClient(fetchImpl);
    client.setToken('kr_x');
    await client.listThreads({ kind: 'group' });
    expect((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[0]).toContain('kind=group');
    await client.listThreadMessages('thread-1', { status: 'acked' });
    expect((fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[0]).toContain(
      '/threads/thread-1/messages?limit=50&offset=0&status=acked',
    );
  });

  it('calls the admin thread endpoints (M5/ADR-0013), not the membership-scoped ones', async () => {
    const fetchImpl = vi.fn(() =>
      Promise.resolve(jsonResponse({ data: [], total: 0, limit: 50, offset: 0 })),
    );
    const client = makeClient(fetchImpl);
    client.setToken('kr_x');
    await client.listAdminThreads({ kind: 'dm' });
    expect((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[0]).toContain(
      '/admin/threads?limit=50&offset=0&kind=dm',
    );
    await client.getAdminThread('thread-1');
    expect((fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[0]).toBe(
      '/admin/threads/thread-1',
    );
    await client.listAdminThreadMessages('thread-1', { status: 'acked' });
    expect((fetchImpl.mock.calls[2] as unknown as [string, RequestInit])[0]).toContain(
      '/admin/threads/thread-1/messages?limit=50&offset=0&status=acked',
    );
  });

  it('calls the queue-depth, dead-letter and requeue endpoints', async () => {
    const fetchImpl = vi.fn((url: string) => {
      if (url === '/admin/queues') {
        return Promise.resolve(
          jsonResponse({ totalPending: 2, totalClaimed: 1, totalDeadLetter: 0, byAgent: [] }),
        );
      }
      if (url.startsWith('/admin/queues/dead-letter')) {
        return Promise.resolve(jsonResponse({ data: [], total: 0, limit: 50, offset: 0 }));
      }
      return Promise.resolve(jsonResponse({ requeued: 2, deadLettered: 1 }));
    });
    const client = makeClient(fetchImpl);
    client.setToken('kr_x');
    const depth = await client.getQueueDepth();
    expect(depth.totalPending).toBe(2);
    const dead = await client.listDeadLetter();
    expect(dead.total).toBe(0);
    const result = await client.requeueExpired();
    expect(result).toEqual({ requeued: 2, deadLettered: 1 });
    const [, requeueInit] = fetchImpl.mock.calls[2] as unknown as [string, RequestInit];
    expect(requeueInit.method).toBe('POST');
  });

  it('falls back to the HTTP status code when the error body is not JSON', async () => {
    const fetchImpl = vi.fn(
      () => Promise.resolve(new Response('Bad Gateway', { status: 502 })),
    );
    const client = makeClient(fetchImpl);
    await expect(client.getMe()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      status: 502,
    } as Partial<ApiError>);
  });
});
