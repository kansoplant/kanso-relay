/**
 * HTTP hardening for invite endpoints (Slice 2): fixed-window
 * rate limits and CSRF origin checks for cookie-authenticated
 * mutations. Session cookies are SameSite=Lax; the Origin check
 * is defense in depth (spec §6: CSRF protection for cookie
 * sessions). Token-capability accept endpoints reject untrusted
 * origins when present but do not require one (the token is the
 * credential, and mail-link pages may suppress Origin).
 */
import { HttpStatus } from '@nestjs/common';
import type { IdentityClock } from './identity.types';
import { InviteError } from './invite.types';

interface Bucket {
  count: number;
  windowStart: number;
}

export class InviteRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly clock: IdentityClock) {}

  /** Throws stable 429 when `key` exceeds limit per window. */
  check(key: string, limit: number, windowMs: number): void {
    const now = this.clock.now();
    let bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStart >= windowMs) {
      bucket = { count: 0, windowStart: now };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      const retryAfterSeconds = Math.max(
        1, Math.ceil((bucket.windowStart + windowMs - now) / 1000));
      throw new InviteError(HttpStatus.TOO_MANY_REQUESTS, 'rate_limited',
        'Too many requests', { retryAfterSeconds });
    }
    if (this.buckets.size > 10000) {
      for (const [k, b] of this.buckets) {
        if (now - b.windowStart >= windowMs) this.buckets.delete(k);
      }
    }
  }
}

export interface OriginHeaders {
  origin?: string | string[];
  'sec-fetch-site'?: string | string[];
}

function headerValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

/**
 * Cookie-authenticated mutation: Origin must be trusted when
 * present; without Origin, Sec-Fetch-Site must prove same-origin
 * (or a direct navigation, `none`). Anything else is a stable 403.
 */
export function assertCsrfOrigin(
  headers: OriginHeaders,
  trustedOrigins: readonly string[],
  requireProof: boolean,
): void {
  const origin = headerValue(headers.origin);
  if (origin !== null) {
    if (!trustedOrigins.includes(origin)) {
      throw new InviteError(HttpStatus.FORBIDDEN, 'csrf_origin_rejected',
        'Origin is not trusted');
    }
    return;
  }
  if (!requireProof) return;
  const fetchSite = headerValue(headers['sec-fetch-site']);
  if (fetchSite === 'same-origin' || fetchSite === 'none') return;
  throw new InviteError(HttpStatus.FORBIDDEN, 'csrf_origin_rejected',
    'Origin is not trusted');
}

/** Client IP for rate-limit keys (socket only; proxy trust is
 *  handled by the pre-auth limiter, invite limits stay coarse). */
export function clientIp(req: {
  socket?: { remoteAddress?: string };
  ip?: string;
}): string {
  return req.socket?.remoteAddress ?? req.ip ?? 'unknown';
}

/** Set Retry-After from a rate-limit error, then rethrow it. */
export function rethrowWithRetryAfter(
  error: unknown,
  res: { setHeader(name: string, value: string): void },
): never {
  const details = (error as { getResponse?: () => unknown })?.getResponse?.() as
    | { error?: { details?: { retryAfterSeconds?: number } } }
    | undefined;
  const retry = details?.error?.details?.retryAfterSeconds;
  if (retry) res.setHeader('retry-after', String(retry));
  throw error;
}

export const INVITE_BINDING_COOKIE = 'relay_invite_binding';

export function bindingCookieHeader(secret: string, maxAgeSeconds: number): string {
  return [
    `${INVITE_BINDING_COOKIE}=${encodeURIComponent(secret)}`,
    'Path=/identity', 'HttpOnly', 'Secure', 'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ].join('; ');
}

export function readBindingCookie(
  cookieHeader: string | string[] | undefined,
): string | null {
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : cookieHeader;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === INVITE_BINDING_COOKIE) {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return null;
      }
    }
  }
  return null;
}
