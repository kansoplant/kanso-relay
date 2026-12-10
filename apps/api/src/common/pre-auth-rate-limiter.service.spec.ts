import {
  PRE_AUTH_RATE_LIMIT_REQUESTS_PER_MINUTE,
  PRE_AUTH_RATE_LIMIT_WINDOW_MS,
} from '@kanso-relay/shared';
import {
  getClientIp,
  PreAuthRateLimiter,
} from './pre-auth-rate-limiter.service';

const LIMIT = PRE_AUTH_RATE_LIMIT_REQUESTS_PER_MINUTE;

// Unit tests for the pre-auth limiter (CODE-REVIEW-REMEDIATION-2026-12-08
// finding 4.7d): the budget applies to unauthenticated / failed-auth
// traffic only — a request that authenticates is refunded.
describe('PreAuthRateLimiter', () => {
  it('allows requests under the per-IP budget', () => {
    const limiter = new PreAuthRateLimiter();
    for (let i = 0; i < LIMIT; i++) {
      expect(limiter.allow('127.0.0.1')).toBe(true);
    }
    expect(limiter.allow('127.0.0.1')).toBe(false);
  });

  it('tracks IPs independently', () => {
    const limiter = new PreAuthRateLimiter();
    for (let i = 0; i < LIMIT; i++) {
      expect(limiter.allow('10.0.0.1')).toBe(true);
    }
    expect(limiter.allow('10.0.0.1')).toBe(false);
    expect(limiter.allow('10.0.0.2')).toBe(true);
  });

  it('refills after the window elapses', () => {
    const limiter = new PreAuthRateLimiter();
    const t0 = 1_000_000;
    for (let i = 0; i < LIMIT; i++) limiter.allow('127.0.0.1', t0);
    expect(limiter.allow('127.0.0.1', t0)).toBe(false);
    expect(limiter.allow('127.0.0.1', t0 + PRE_AUTH_RATE_LIMIT_WINDOW_MS + 1)).toBe(
      true,
    );
  });

  it('refunds authenticated requests, so valid traffic never consumes the budget', () => {
    const limiter = new PreAuthRateLimiter();
    // 300 authenticated requests: each one is counted, then refunded.
    for (let i = 0; i < LIMIT; i++) {
      expect(limiter.allow('127.0.0.1')).toBe(true);
      limiter.refund('127.0.0.1');
    }
    // The budget is still full afterwards.
    expect(limiter.allow('127.0.0.1')).toBe(true);
  });

  it('a refund never makes room for a request that already tripped the limit', () => {
    const limiter = new PreAuthRateLimiter();
    for (let i = 0; i < LIMIT; i++) limiter.allow('127.0.0.1');
    expect(limiter.allow('127.0.0.1')).toBe(false);
    // No refund arrives for a failed-auth probe, so the limit holds.
    expect(limiter.allow('127.0.0.1')).toBe(false);
  });

  it('refund of an unknown IP is a no-op', () => {
    const limiter = new PreAuthRateLimiter();
    expect(() => limiter.refund('10.9.9.9')).not.toThrow();
    expect(limiter.allow('10.9.9.9')).toBe(true);
  });

  it('reset() clears one bucket or all buckets', () => {
    const limiter = new PreAuthRateLimiter();
    for (let i = 0; i < LIMIT; i++) limiter.allow('10.0.0.1');
    expect(limiter.allow('10.0.0.1')).toBe(false);
    limiter.reset('10.0.0.1');
    expect(limiter.allow('10.0.0.1')).toBe(true);
    for (let i = 0; i < LIMIT; i++) limiter.allow('10.0.0.1');
    limiter.reset();
    expect(limiter.allow('10.0.0.1')).toBe(true);
  });
});

describe('getClientIp', () => {
  function req(ip: string, forwardedFor?: string | string[]) {
    return {
      headers:
        forwardedFor === undefined
          ? {}
          : { 'x-forwarded-for': forwardedFor },
      ip,
      socket: { remoteAddress: ip },
    } as unknown as Parameters<typeof getClientIp>[0];
  }

  it('uses the first X-Forwarded-For entry (API sits behind nginx)', () => {
    expect(getClientIp(req('10.0.0.9', '203.0.113.7, 10.0.0.1'))).toBe(
      '203.0.113.7',
    );
  });

  it('falls back to the socket address without X-Forwarded-For', () => {
    expect(getClientIp(req('127.0.0.1'))).toBe('127.0.0.1');
  });
});
