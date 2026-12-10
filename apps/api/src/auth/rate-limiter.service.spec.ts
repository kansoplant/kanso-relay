import { RateLimiterService } from './rate-limiter.service';

describe('RateLimiterService', () => {
  const CAPACITY = 60;
  const WINDOW_MS = 60_000;

  it('allows up to 60 requests per minute, then denies', () => {
    const limiter = new RateLimiterService();
    const t0 = 1_000_000;
    for (let i = 0; i < CAPACITY; i++) {
      expect(limiter.consume('agent-1', t0)).toBe(true);
    }
    expect(limiter.consume('agent-1', t0)).toBe(false);
    expect(limiter.remaining('agent-1', t0)).toBe(0);
  });

  it('refills continuously: 1 token per second for a 60/min bucket', () => {
    const limiter = new RateLimiterService();
    const t0 = 1_000_000;
    for (let i = 0; i < CAPACITY; i++) limiter.consume('agent-1', t0);
    expect(limiter.consume('agent-1', t0 + 500)).toBe(false);
    expect(limiter.consume('agent-1', t0 + 1000)).toBe(true);
    expect(limiter.remaining('agent-1', t0 + 1000)).toBe(0);
  });

  it('refills to full after a whole idle window', () => {
    const limiter = new RateLimiterService();
    const t0 = 1_000_000;
    for (let i = 0; i < CAPACITY; i++) limiter.consume('agent-1', t0);
    expect(limiter.remaining('agent-1', t0 + WINDOW_MS)).toBe(CAPACITY);
  });

  it('tracks buckets independently per key', () => {
    const limiter = new RateLimiterService();
    const t0 = 1_000_000;
    for (let i = 0; i < CAPACITY; i++) limiter.consume('agent-1', t0);
    expect(limiter.consume('agent-2', t0)).toBe(true);
  });

  it('reset() clears one bucket or all buckets', () => {
    const limiter = new RateLimiterService();
    const t0 = 1_000_000;
    for (let i = 0; i < CAPACITY; i++) limiter.consume('agent-1', t0);
    limiter.reset('agent-1');
    expect(limiter.consume('agent-1', t0)).toBe(true);
    for (let i = 0; i < CAPACITY - 1; i++) limiter.consume('agent-1', t0);
    limiter.reset();
    expect(limiter.remaining('agent-1', t0)).toBe(CAPACITY);
  });

  it('admin capacity (120/min) allows 120 requests, then denies', () => {
    const limiter = new RateLimiterService();
    const t0 = 1_000_000;
    const ADMIN_CAPACITY = 120;
    for (let i = 0; i < ADMIN_CAPACITY; i++) {
      expect(limiter.consume('admin-1', t0, ADMIN_CAPACITY)).toBe(true);
    }
    expect(limiter.consume('admin-1', t0, ADMIN_CAPACITY)).toBe(false);
    expect(limiter.remaining('admin-1', t0, ADMIN_CAPACITY)).toBe(0);
  });

  it('admin and agent buckets are independent per key', () => {
    const limiter = new RateLimiterService();
    const t0 = 1_000_000;
    for (let i = 0; i < CAPACITY; i++) limiter.consume('agent-1', t0);
    // A different key with admin capacity is unaffected by agent-1.
    expect(limiter.consume('admin-1', t0, 120)).toBe(true);
    expect(limiter.remaining('admin-1', t0, 120)).toBe(119);
  });

  it('adopting a larger capacity caps the balance at the new capacity', () => {
    const limiter = new RateLimiterService();
    const t0 = 1_000_000;
    for (let i = 0; i < CAPACITY; i++) limiter.consume('agent-1', t0);
    // Same key, now with admin capacity: balance refills toward 120.
    expect(limiter.remaining('agent-1', t0 + 60_000, 120)).toBe(120);
  });

  it('evicts idle, fully-refilled buckets on the next consume (lazy sweep)', () => {
    // CODE-REVIEW-REMEDIATION-2026-12-08 finding 4.7(f): buckets live
    // in a Map with no eviction, so the map grows with every agent id
    // ever seen. A bucket idle > 2 windows has refilled to full, so
    // it is provably unused and may be dropped.
    const limiter = new RateLimiterService();
    const t0 = 1_000_000;
    for (let i = 0; i < CAPACITY; i++) limiter.consume('agent-A', t0);
    expect(limiter.has('agent-A')).toBe(true);
    expect(limiter.size()).toBe(1);

    // 2 h later, a consume for another key sweeps A away.
    expect(limiter.consume('agent-B', t0 + 2 * 60 * 60 * 1000)).toBe(true);
    expect(limiter.has('agent-A')).toBe(false);
    expect(limiter.has('agent-B')).toBe(true);
    expect(limiter.size()).toBe(1);
  });

  it('keeps buckets that were used recently (no sweep below 2 windows idle)', () => {
    const limiter = new RateLimiterService();
    const t0 = 1_000_000;
    for (let i = 0; i < CAPACITY; i++) limiter.consume('agent-A', t0);
    // 90 s later (under 2 windows): A survives a consume for B.
    expect(limiter.consume('agent-B', t0 + 90_000)).toBe(true);
    expect(limiter.has('agent-A')).toBe(true);
    expect(limiter.size()).toBe(2);
  });
});
