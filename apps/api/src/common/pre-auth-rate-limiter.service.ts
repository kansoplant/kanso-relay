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
 * Client IP: the socket address, unless `TRUSTED_PROXY_HOPS`
 * declares how many appending proxies sit between the client and
 * this API (Review V2 finding 6.5). `X-Forwarded-For` is
 * client-controlled at its left end — any caller can prepend fake
 * entries — so the header is only trusted when the deployment
 * states the proxy chain, and then only the entry the outermost
 * trusted proxy appended is used (see `getClientIp`). Default is
 * 0 hops: the header is ignored entirely and every request keys on
 * the socket, so rotating a spoofed header cannot mint fresh
 * budgets. All agents behind one shared NAT egress (or one proxy,
 * when trust is off) share one budget; that is the intended
 * trade-off for a pre-auth limit, and 300/min of *failed* auth is
 * far above legitimate use.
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
  /**
   * Appending proxies trusted in front of the API, from
   * `TRUSTED_PROXY_HOPS` (read once at startup; default 0 = trust
   * no `X-Forwarded-For`). See `resolveTrustedProxyHops`.
   */
  readonly trustedProxyHops = resolveTrustedProxyHops(
    process.env.TRUSTED_PROXY_HOPS,
  );

  /**
   * Rate-limit identity for a request under the configured proxy
   * trust. Middleware, guard and MCP refund path must all key
   * through here so counting and refunding always agree.
   */
  clientIp(req: ClientIpRequest): string {
    return getClientIp(req, this.trustedProxyHops);
  }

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

/**
 * Parse `TRUSTED_PROXY_HOPS`: a non-negative integer count of
 * proxies that append to `X-Forwarded-For` between the client and
 * this API. Unset, empty or invalid values resolve to 0 — trust
 * nothing, key on the socket (fail closed; a typo must never turn
 * a spoofable header into the rate-limit identity).
 */
export function resolveTrustedProxyHops(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 0;
  const hops = Number(raw);
  if (!Number.isInteger(hops) || hops < 0) {
    console.warn(
      `TRUSTED_PROXY_HOPS=${JSON.stringify(raw)} is not a non-negative ` +
        'integer; ignoring X-Forwarded-For (0 trusted hops)',
    );
    return 0;
  }
  return hops;
}

/**
 * Rate-limit identity for a request.
 *
 * With `trustedProxyHops = 0` (the default) `X-Forwarded-For` is
 * ignored and the socket address is the identity.
 *
 * With N > 0, exactly N proxies in front of the API are assumed
 * to append the address they received the request from to
 * `X-Forwarded-For` (nginx `$proxy_add_x_forwarded_for`, the
 * Cloudflare edge, …). The entry appended by the outermost
 * trusted proxy — index `entries.length - N` — is the real client
 * as seen by that proxy; everything to its left is
 * client-supplied and ignored, so prepending fake entries cannot
 * change the identity. Example, trial chain (Cloudflare Tunnel →
 * nginx → API, N = 2): a client sending `X-Forwarded-For: 1.2.3.4`
 * arrives as `1.2.3.4, <real client>, <cloudflared>` and keys on
 * `<real client>`.
 *
 * If the header has fewer entries than the declared chain, the
 * request did not traverse the declared proxies (direct access,
 * a health check, a misconfigured hop count) — the header cannot
 * be verified, so fall back to the socket address rather than
 * trusting a shorter, possibly fully client-written chain.
 *
 * The socket address is preferred over `req.ip`: Express only
 * derives `req.ip` from `X-Forwarded-For` when its `trust proxy`
 * setting is enabled (it is not — see `main.ts`), and this
 * function must stay correct even if that ever changes. This is
 * the only place in the API that reads `X-Forwarded-For`.
 */
export function getClientIp(
  req: ClientIpRequest,
  trustedProxyHops = 0,
): string {
  const socketIp = req.socket?.remoteAddress ?? req.ip ?? 'unknown';
  if (trustedProxyHops <= 0) return socketIp;
  const forwarded = req.headers?.['x-forwarded-for'];
  const entries = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)
    ?.split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!entries || entries.length < trustedProxyHops) return socketIp;
  return entries[entries.length - trustedProxyHops];
}
