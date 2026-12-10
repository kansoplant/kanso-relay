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

  it('keys on the first X-Forwarded-For entry, not the proxy socket', () => {
    const middleware = new PreAuthRateLimitMiddleware(new PreAuthRateLimiter());
    for (let i = 0; i < LIMIT; i++) {
      middleware.use(
        mockReq('10.0.0.9', '203.0.113.7, 10.0.0.1'),
        mockRes().res,
        jest.fn(),
      );
    }
    // Same client IP behind the proxy: limited even from a new socket.
    const { res, status } = mockRes();
    const next: NextFunction = jest.fn();
    middleware.use(mockReq('10.0.0.9', '203.0.113.7, 10.0.0.1'), res, next);
    expect(status).toHaveBeenCalledWith(429);
    expect(next).not.toHaveBeenCalled();
    // A different forwarded client is unaffected.
    const otherNext: NextFunction = jest.fn();
    middleware.use(
      mockReq('10.0.0.9', '203.0.113.8, 10.0.0.1'),
      mockRes().res,
      otherNext,
    );
    expect(otherNext).toHaveBeenCalledTimes(1);
  });
});
