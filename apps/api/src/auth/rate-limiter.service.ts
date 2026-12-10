/**
 * RateLimiterService — in-memory token bucket, 60 requests/minute/agent
 * (specification §3.2 FR-A6, rest.md §2), 120 requests/minute for admin
 * tokens (scope=admin, Owner decision 2026-12-08, ADR-0015).
 *
 * LIMITATION (single-instance only): buckets live in process memory.
 * - State is lost on restart (a restart refills every bucket).
 * - With more than one API instance, each instance enforces its own
 *   60/min (agent) / 120/min (admin) — the effective limit becomes
 *   that *per instance*.
 * That is acceptable for the MVP: the relay is a single-instance
 * monolith (ARCHITECTURE.md §1, NFR-5 — no HA, no Redis in MVP).
 * If the relay ever scales past one instance, replace this with a
 * shared store (e.g. a `rate_limits` table or Redis) behind the same
 * `consume()` interface — callers must not change.
 *
 * The guard (`BearerAuthGuard`) and the MCP auth path (Worker C) share
 * this service, so REST and MCP enforce the same limit.
 */
import { Injectable } from '@nestjs/common';
import {
  RATE_LIMIT_REQUESTS_PER_MINUTE,
  RATE_LIMIT_WINDOW_MS,
} from '@kanso-relay/shared';

interface Bucket {
  /** Whole tokens currently available. */
  tokens: number;
  /** Timestamp (ms) of the last refill calculation. */
  lastRefillMs: number;
  /** Capacity this bucket was created with (agent 60, admin 120). */
  capacity: number;
}

@Injectable()
export class RateLimiterService {
  private readonly buckets = new Map<string, Bucket>();
  private readonly windowMs: number = RATE_LIMIT_WINDOW_MS;

  /**
   * Try to spend one token for `key` (an agent id). Returns `true` when
   * allowed, `false` when the bucket is empty (caller returns 429).
   * `nowMs` is injectable for tests. `capacity` selects the bucket
   * size: agent 60/min by default, admin 120/min when the caller
   * passes `ADMIN_RATE_LIMIT_REQUESTS_PER_MINUTE`. A token's scope
   * never changes, so a bucket's capacity is stable in practice; if
   * a different capacity is passed for an existing bucket, the bucket
   * adopts it (tokens are capped at the new capacity on next refill).
   */
  consume(
    key: string,
    nowMs: number = Date.now(),
    capacity: number = RATE_LIMIT_REQUESTS_PER_MINUTE,
  ): boolean {
    this.sweep(nowMs);
    const bucket = this.refill(key, nowMs, capacity);
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  }

  /** Tokens currently available for `key` (0 when limited). */
  remaining(
    key: string,
    nowMs: number = Date.now(),
    capacity: number = RATE_LIMIT_REQUESTS_PER_MINUTE,
  ): number {
    this.sweep(nowMs);
    return Math.floor(this.refill(key, nowMs, capacity).tokens);
  }

  /** Drop one bucket (or all buckets) — used by tests and admin resets. */
  reset(key?: string): void {
    if (key === undefined) {
      this.buckets.clear();
    } else {
      this.buckets.delete(key);
    }
  }

  /** Number of live buckets (test hook). */
  size(): number {
    return this.buckets.size;
  }

  /** Whether a bucket exists for `key` (test hook). */
  has(key: string): boolean {
    return this.buckets.has(key);
  }

  /**
   * Lazy eviction (finding 4.7f): drop buckets that are provably
   * unused — idle for more than two windows AND refilled to full.
   * A bucket idle that long has necessarily refilled to capacity
   * (refill rate is capacity per window), so the second check is
   * belt-and-braces against future refill changes. Runs on every
   * `consume`/`remaining` instead of a background timer, so there is
   * no timer lifecycle to manage and the behaviour is deterministic
   * in tests. O(buckets) per call, bounded by the number of agents.
   */
  private sweep(nowMs: number): void {
    for (const [key, bucket] of this.buckets) {
      const elapsedMs = nowMs - bucket.lastRefillMs;
      if (elapsedMs <= 2 * this.windowMs) {
        continue;
      }
      const refilledTokens =
        bucket.tokens + elapsedMs * (bucket.capacity / this.windowMs);
      if (refilledTokens >= bucket.capacity) {
        this.buckets.delete(key);
      }
    }
  }

  private refill(key: string, nowMs: number, capacity: number): Bucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: capacity, lastRefillMs: nowMs, capacity };
      this.buckets.set(key, bucket);
      return bucket;
    }
    if (bucket.capacity !== capacity) {
      // Scope never changes for a token; this only happens if the
      // configured limit changes. Adopt the new capacity, capping
      // the current balance so no burst exceeds it.
      bucket.capacity = capacity;
      bucket.tokens = Math.min(bucket.tokens, capacity);
    }
    const refillRatePerMs = bucket.capacity / this.windowMs;
    const elapsedMs = Math.max(0, nowMs - bucket.lastRefillMs);
    if (elapsedMs > 0) {
      bucket.tokens = Math.min(
        bucket.capacity,
        bucket.tokens + elapsedMs * refillRatePerMs,
      );
      bucket.lastRefillMs = nowMs;
    }
    return bucket;
  }
}
