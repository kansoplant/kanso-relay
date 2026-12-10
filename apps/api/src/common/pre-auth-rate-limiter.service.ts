/**
 * PreAuthRateLimiter — cheap per-IP fixed-window limiter that runs
 * BEFORE any token verification (CODE-REVIEW-REMEDIATION-2026-12-08
 * finding 4.7d).
 *
 * Before this, `BearerAuthGuard` called `AuthService.verifyToken`
 * (a database lookup) before any rate limiting, so a flood of bad
 * tokens hit the database at full rate. The middleware
 * (`PreAuthRateLimitMiddleware`) calls `allow()` first and answers
 * 429 itself — no database, no guard, no `verifyToken` — once the
 * budget (`PRE_AUTH_RATE_LIMIT_REQUESTS_PER_MINUTE` per minute) is
 * spent. The per-agent token bucket after auth is unchanged.
 *
 * Refunds: the limiter counts ALL requests, but a request that
 * authenticates successfully is refunded (`refund()`, called by
 * `BearerAuthGuard` and the MCP auth path right after `verifyToken`
 * succeeds). Only unauthenticated / failed-auth traffic therefore
 * consumes the budget — which is the traffic this limit exists for —
 * and a legitimate suite or a busy dashboard can never trip it by
 * sending many valid requests. Requests to public endpoints (e.g.
 * `GET /health`) are never refunded; dashboard polling is far below
 * the budget.
 *
 * Client IP: the first `X-Forwarded-For` entry when present (the API
 * is only ever reached through nginx — port 3000 is never public —
 * so the proxy-supplied header is trusted), else the socket address.
 * All agents behind one shared NAT egress share one budget; that is
 * the intended trade-off for a pre-auth limit, and 300/min of
 * *failed* auth is far above legitimate use.
 */
import { Injectable } from '@nestjs/common';
import {
  PRE_AUTH_RATE_LIMIT_REQUESTS_PER_MINUTE,
  PRE_AUTH_RATE_LIMIT_WINDOW_MS,
} from '@kanso-relay/shared';

interface IpBucket {
  /** Requests seen in the current window (net of refunds). */
  count: number;
  /** Timestamp (ms) the current window started. */
  windowStartMs: number;
}

@Injectable()
export class PreAuthRateLimiter {
  private readonly buckets = new Map<string, IpBucket>();
  private readonly limit = PRE_AUTH_RATE_LIMIT_REQUESTS_PER_MINUTE;
  private readonly windowMs = PRE_AUTH_RATE_LIMIT_WINDOW_MS;

  /** Requests allowed per IP per window (for 429 messages). */
  get requestsPerMinute(): number {
    return this.limit;
  }

  /** Window length in seconds (for the Retry-After header). */
  get windowSeconds(): number {
    return Math.ceil(this.windowMs / 1000);
  }

  /**
   * Count one request from `ip` in the current fixed window.
   * Returns `false` when the budget is spent (caller answers 429).
   */
  allow(ip: string, nowMs: number = Date.now()): boolean {
    let bucket = this.buckets.get(ip);
    if (!bucket || nowMs - bucket.windowStartMs >= this.windowMs) {
      bucket = { count: 0, windowStartMs: nowMs };
      this.buckets.set(ip, bucket);
    }
    bucket.count += 1;
    return bucket.count <= this.limit;
  }

  /**
   * Give one request back: called when a request authenticates
   * successfully, so valid traffic never consumes the budget.
   * A bucket refunded to zero is dropped (its window restarts on
   * the next request from that IP).
   */
  refund(ip: string): void {
    const bucket = this.buckets.get(ip);
    if (!bucket) return;
    bucket.count -= 1;
    if (bucket.count <= 0) {
      this.buckets.delete(ip);
    }
  }

  /** Drop one IP bucket (or all buckets) — used by tests. */
  reset(key?: string): void {
    if (key === undefined) {
      this.buckets.clear();
    } else {
      this.buckets.delete(key);
    }
  }
}

/**
 * Minimal request shape `getClientIp` needs: the full Express
 * `Request` in the middleware, or the slimmer `RequestWithAgent`
 * the guard sees. Header names are lower-cased by Express.
 */
export interface ClientIpRequest {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
}

/** First `X-Forwarded-For` entry, else the socket address. */
export function getClientIp(req: ClientIpRequest): string {
  const forwarded = req.headers?.['x-forwarded-for'];
  const first = Array.isArray(forwarded)
    ? forwarded[0]
    : forwarded?.split(',')[0]?.trim();
  if (first) return first;
  return req.ip ?? req.socket?.remoteAddress ?? 'unknown';
}
