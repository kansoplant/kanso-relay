import type { NextFunction, Request, Response } from 'express';
import { PRE_AUTH_RATE_LIMIT_REQUESTS_PER_MINUTE } from '@kanso-relay/shared';
import { PreAuthRateLimitMiddleware } from './pre-auth-rate-limit.middleware';
import { PreAuthRateLimiter } from './pre-auth-rate-limiter.service';

const LIMIT = PRE_AUTH_RATE_LIMIT_REQUESTS_PER_MINUTE;

function mockReq(ip: string, forwardedFor?: string): Request {
  return {
    headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
    ip,
    socket: { remoteAddress: ip },
  } as unknown as Request;
}

function mockRes(): {
  res: Response;
  status: jest.Mock;
  json: jest.Mock;
  setHeader: jest.Mock;
} {
  const status = jest.fn().mockReturnThis();
  const json = jest.fn().mockReturnThis();
  const setHeader = jest.fn();
  const res = { status, json, setHeader } as unknown as Response;
  return { res, status, json, setHeader };
}

// Repro for CODE-REVIEW-REMEDIATION-2026-12-08 finding 4.7(d): there
// is no rate limit before `AuthService.verifyToken`, so every bad-token
// probe costs a database lookup. The middleware must 429 before the
// downstream guard ever runs.
describe('PreAuthRateLimitMiddleware', () => {
  it('passes requests under the per-IP budget to the next handler', () => {
    const middleware = new PreAuthRateLimitMiddleware(new PreAuthRateLimiter());
    const next: NextFunction = jest.fn();
    for (let i = 0; i < LIMIT; i++) {
      middleware.use(mockReq('127.0.0.1'), mockRes().res, next);
    }
    expect(next).toHaveBeenCalledTimes(LIMIT);
  });

  it('returns 429 RATE_LIMITED once the budget is spent, and the downstream guard never runs', () => {
    const middleware = new PreAuthRateLimitMiddleware(new PreAuthRateLimiter());
    // Downstream stand-in for BearerAuthGuard: would call verifyToken.
    const verifyToken = jest.fn().mockResolvedValue({ agentId: 'agent-1' });
    const next: NextFunction = jest.fn(() => {
      void verifyToken('kr_probe');
    });
    for (let i = 0; i < LIMIT; i++) {
      middleware.use(mockReq('127.0.0.1'), mockRes().res, jest.fn());
    }

    const { res, status, json, setHeader } = mockRes();
    middleware.use(mockReq('127.0.0.1'), res, next);

    expect(status).toHaveBeenCalledWith(429);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'RATE_LIMITED' }),
      }),
    );
    expect(setHeader).toHaveBeenCalledWith('Retry-After', expect.any(String));
    expect(next).not.toHaveBeenCalled();
    expect(verifyToken).not.toHaveBeenCalled();
  });

  // Review V2 finding 6.5: replaces the old "keys on the first
  // X-Forwarded-For entry" expectation. That entry is
  // client-controlled; trusting it let a caller mint a fresh
  // budget per request by rotating the header.
  it('by default ignores X-Forwarded-For: rotating a spoofed header from one socket still trips the limit', () => {
    const saved = process.env.TRUSTED_PROXY_HOPS;
    delete process.env.TRUSTED_PROXY_HOPS;
    try {
      const middleware = new PreAuthRateLimitMiddleware(
        new PreAuthRateLimiter(),
      );
      for (let i = 0; i < LIMIT; i++) {
        middleware.use(
          mockReq('10.0.0.9', `198.51.100.${i % 250}, 10.0.0.1`),
          mockRes().res,
          jest.fn(),
        );
      }
      const { res, status } = mockRes();
      const next: NextFunction = jest.fn();
      middleware.use(mockReq('10.0.0.9', '203.0.113.99, 10.0.0.1'), res, next);
      expect(status).toHaveBeenCalledWith(429);
      expect(next).not.toHaveBeenCalled();
    } finally {
      if (saved === undefined) delete process.env.TRUSTED_PROXY_HOPS;
      else process.env.TRUSTED_PROXY_HOPS = saved;
    }
  });

  it('with TRUSTED_PROXY_HOPS=2 keys on the real client behind Cloudflare + nginx, not the spoofed prefix', () => {
    const saved = process.env.TRUSTED_PROXY_HOPS;
    process.env.TRUSTED_PROXY_HOPS = '2';
    try {
      const middleware = new PreAuthRateLimitMiddleware(
        new PreAuthRateLimiter(),
      );
      // Client rotates a spoofed first entry; Cloudflare appends
      // the real client, nginx appends the tunnel address.
      for (let i = 0; i < LIMIT; i++) {
        middleware.use(
          mockReq('10.0.0.9', `198.51.100.${i % 250}, 203.0.113.7, 172.18.0.1`),
          mockRes().res,
          jest.fn(),
        );
      }
      const { res, status } = mockRes();
      const next: NextFunction = jest.fn();
      middleware.use(
        mockReq('10.0.0.9', '1.2.3.4, 203.0.113.7, 172.18.0.1'),
        res,
        next,
      );
      expect(status).toHaveBeenCalledWith(429);
      expect(next).not.toHaveBeenCalled();
      // A different real client behind the same proxies is unaffected.
      const otherNext: NextFunction = jest.fn();
      middleware.use(
        mockReq('10.0.0.9', '1.2.3.4, 203.0.113.8, 172.18.0.1'),
        mockRes().res,
        otherNext,
      );
      expect(otherNext).toHaveBeenCalledTimes(1);
    } finally {
      if (saved === undefined) delete process.env.TRUSTED_PROXY_HOPS;
      else process.env.TRUSTED_PROXY_HOPS = saved;
    }
  });
});
