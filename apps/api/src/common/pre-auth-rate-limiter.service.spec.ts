import {
  PRE_AUTH_RATE_LIMIT_REQUESTS_PER_MINUTE,
  PRE_AUTH_RATE_LIMIT_WINDOW_MS,
} from '@kanso-relay/shared';
import {
  getClientIp,
  PreAuthRateLimiter,
  resolveTrustedProxyHops,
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

// Review V2 finding 6.5: the first X-Forwarded-For entry is
// client-controlled, so it must never be the identity unless the
// deployment declares a trusted proxy chain. These tests replace
// the old "keys on the first XFF entry" expectation on purpose.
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

  it('ignores X-Forwarded-For by default (0 trusted hops) and keys on the socket', () => {
    expect(getClientIp(req('10.0.0.9', '203.0.113.7, 10.0.0.1'))).toBe(
      '10.0.0.9',
    );
    expect(getClientIp(req('10.0.0.9', '198.51.100.1'), 0)).toBe('10.0.0.9');
  });

  it('with 1 trusted hop, keys on the entry that proxy appended, not a spoofed prefix', () => {
    // Client sent "1.2.3.4"; nginx appended the real client.
    expect(getClientIp(req('10.0.0.9', '1.2.3.4, 203.0.113.7'), 1)).toBe(
      '203.0.113.7',
    );
    // No spoofed prefix: the single entry is the appended client.
    expect(getClientIp(req('10.0.0.9', '203.0.113.7'), 1)).toBe(
      '203.0.113.7',
    );
  });

  it('with 2 trusted hops (Cloudflare Tunnel → nginx), keys on the real client and rotating a spoofed prefix changes nothing', () => {
    const chain = (spoofed: string) =>
      `${spoofed}, 203.0.113.7, 172.18.0.1`;
    expect(getClientIp(req('10.0.0.9', chain('1.2.3.4')), 2)).toBe(
      '203.0.113.7',
    );
    expect(getClientIp(req('10.0.0.9', chain('5.6.7.8')), 2)).toBe(
      '203.0.113.7',
    );
    // A different real client behind the same proxies is distinct.
    expect(
      getClientIp(req('10.0.0.9', '1.2.3.4, 203.0.113.8, 172.18.0.1'), 2),
    ).toBe('203.0.113.8');
  });

  it('accepts the multi-header (array) form of X-Forwarded-For', () => {
    expect(
      getClientIp(req('10.0.0.9', ['1.2.3.4', '203.0.113.7, 172.18.0.1']), 2),
    ).toBe('203.0.113.7');
  });

  it('falls back to the socket address without X-Forwarded-For', () => {
    expect(getClientIp(req('127.0.0.1'))).toBe('127.0.0.1');
    expect(getClientIp(req('127.0.0.1'), 2)).toBe('127.0.0.1');
    expect(getClientIp(req('127.0.0.1', ''), 2)).toBe('127.0.0.1');
  });

  it('falls back to the socket when the header is shorter than the declared chain', () => {
    // Declared 2 hops but only one entry arrived: the request did
    // not traverse both proxies, so the entry is unverifiable.
    expect(getClientIp(req('10.0.0.9', '203.0.113.7'), 2)).toBe('10.0.0.9');
  });
});

describe('resolveTrustedProxyHops', () => {
  it('defaults to 0 (trust nothing) when unset or empty', () => {
    expect(resolveTrustedProxyHops(undefined)).toBe(0);
    expect(resolveTrustedProxyHops('')).toBe(0);
    expect(resolveTrustedProxyHops('  ')).toBe(0);
    expect(resolveTrustedProxyHops('0')).toBe(0);
  });

  it('parses a non-negative integer hop count', () => {
    expect(resolveTrustedProxyHops('1')).toBe(1);
    expect(resolveTrustedProxyHops('2')).toBe(2);
  });

  it('fails closed to 0 on invalid values', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(resolveTrustedProxyHops('true')).toBe(0);
      expect(resolveTrustedProxyHops('-1')).toBe(0);
      expect(resolveTrustedProxyHops('1.5')).toBe(0);
      expect(warn).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
    }
  });

  it('the limiter reads TRUSTED_PROXY_HOPS from the environment at construction', () => {
    const saved = process.env.TRUSTED_PROXY_HOPS;
    try {
      delete process.env.TRUSTED_PROXY_HOPS;
      expect(new PreAuthRateLimiter().trustedProxyHops).toBe(0);
      process.env.TRUSTED_PROXY_HOPS = '2';
      const limiter = new PreAuthRateLimiter();
      expect(limiter.trustedProxyHops).toBe(2);
      expect(
        limiter.clientIp({
          headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.7, 172.18.0.1' },
          socket: { remoteAddress: '10.0.0.9' },
        }),
      ).toBe('203.0.113.7');
    } finally {
      if (saved === undefined) delete process.env.TRUSTED_PROXY_HOPS;
      else process.env.TRUSTED_PROXY_HOPS = saved;
    }
  });
});
